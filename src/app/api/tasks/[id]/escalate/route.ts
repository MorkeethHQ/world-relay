import { NextRequest, NextResponse } from "next/server";
import { getTask } from "@/lib/store";
import { assertTaskCompletion, disputeTaskAssertion, settleTaskAssertion, getUmaDisputeState, isUmaEnabled } from "@/lib/uma-oracle";
import { broadcastEvent } from "@/lib/sse";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { serverPayoutsOpen } from "@/lib/server-payouts";
import { addressMatches, getAuthedAddress } from "@/lib/session";

// A bond is not a payout, so it is not queued. The person can ask again.
const pausedText = "Outside review is paused right now. Nothing was sent and your proof is unchanged. Please try again later.";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const state = await getUmaDisputeState(id);
  return NextResponse.json({
    umaEnabled: isUmaEnabled(),
    dispute: state,
  });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const ip = getClientIp(req);
  const { ok } = await rateLimit(`escalate:${ip}`, 5, 60_000);
  if (!ok) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  if (!isUmaEnabled()) {
    return NextResponse.json({ error: "UMA Oracle not configured" }, { status: 503 });
  }

  const body = await req.json().catch(() => null);
  const action = body?.action;
  if (!action) {
    return NextResponse.json({ error: "Missing action" }, { status: 400 });
  }

  // The server pays the bond, so the person is whoever the session says. An
  // address in the body proves nothing and is not read.
  const actor = getAuthedAddress(req, Date.now());
  if (!actor) {
    return NextResponse.json({ error: "Re-open FAVOUR to sign in again, then this will go through.", code: "reauth_required" }, { status: 401 });
  }

  const task = await getTask(id);
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  if (action === "assert") {
    if (!addressMatches(actor, task.claimant)) {
      return NextResponse.json({ error: "Only the runner can assert completion" }, { status: 403 });
    }
    if (task.verificationResult?.verdict !== "flag") {
      return NextResponse.json({ error: "Can only escalate flagged tasks" }, { status: 400 });
    }

    if (!await serverPayoutsOpen()) return NextResponse.json({ paused: true, message: pausedText });
    const result = await assertTaskCompletion(id, task.description, actor);
    if (!result) {
      return NextResponse.json({ error: "Failed to submit assertion" }, { status: 500 });
    }

    await broadcastEvent("task:verified", {
      taskId: id,
      description: task.description.slice(0, 60),
      status: "disputed",
      timestamp: new Date().toISOString(),
    });

    return NextResponse.json({
      action: "asserted",
      assertionId: result.assertionId,
      txHash: result.txHash,
      challengeWindow: "2 hours",
    });
  }

  if (action === "dispute") {
    if (!addressMatches(actor, task.poster)) {
      return NextResponse.json({ error: "Only the poster can dispute" }, { status: 403 });
    }

    if (!await serverPayoutsOpen()) return NextResponse.json({ paused: true, message: pausedText });
    const result = await disputeTaskAssertion(id, actor);
    if (!result) {
      return NextResponse.json({ error: "Failed to dispute — no active assertion or already disputed" }, { status: 400 });
    }

    return NextResponse.json({
      action: "disputed",
      txHash: result.txHash,
    });
  }

  if (action === "settle") {
    if (!addressMatches(actor, task.claimant) && !addressMatches(actor, task.poster)) {
      return NextResponse.json({ error: "Only the two people on this favour can settle it" }, { status: 403 });
    }
    if (!await serverPayoutsOpen()) return NextResponse.json({ paused: true, message: pausedText });
    const result = await settleTaskAssertion(id);
    if (!result) {
      return NextResponse.json({ error: "Failed to settle — assertion not ready" }, { status: 400 });
    }

    return NextResponse.json({
      action: "settled",
      resolution: result.resolution,
      txHash: result.txHash,
    });
  }

  return NextResponse.json({ error: "Invalid action. Use: assert, dispute, settle" }, { status: 400 });
}
