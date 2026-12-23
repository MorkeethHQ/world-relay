import { getAuthedAddress, ownerRefusal } from "@/lib/session";
import { NextRequest, NextResponse } from "next/server";
import { getTask, setOnChainId, setTaskAgent } from "@/lib/store";
import { getAgent } from "@/lib/agents";
import { isEscrowTaskFunded } from "@/lib/escrow";
import { toApiTask, isHiddenTask } from "@/lib/task-serializer";
import { CUSTODY_RETIRED } from "@/lib/custody";
import { isPayoutWaiting } from "@/lib/server-payouts";

// The detail view is the same allow list as the feed (toApiTask). It used to
// be "everything except claimCode", which published the next private field
// by default (hardening pass, 2026-10-13).

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const task = await getTask(id);

  // R16: an operator-hidden task answers 404, the same as one that does not
  // exist. It is still stored; hiding is never deleting.
  if (!task || isHiddenTask(task)) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  const viewer = getAuthedAddress(req, Date.now());
  const apiTask = toApiTask(task, viewer);
  // The helper only: their accepted work is done and the pause holds the money.
  const payoutWaiting = apiTask.isClaimant && task.status === "completed" && task.rewardType !== "points" && await isPayoutWaiting(task);
  return NextResponse.json({ task: payoutWaiting ? { ...apiTask, payoutWaiting } : apiTask }, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (!body) {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }

  // Custody retired: binding an escrow deposit to a task is an ENTER path, and
  // this PATCH is the one that survived the POST gate. Checked before the task
  // lookup — the answer must not depend on whether the row happens to exist.
  // Historical rows keep their existing markers; this blocks NEW bindings only.
  if (CUSTODY_RETIRED && (body.onChainId != null || body.escrowTxHash != null)) {
    return NextResponse.json({
      error: "Custody retired",
      detail: "FAVOUR no longer escrows bounties, so a task cannot be bound to an escrow deposit.",
    }, { status: 410 });
  }

  const task = await getTask(id);
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  // Auth: only the original poster or admin can PATCH
  const ADMIN_SECRET = process.env.ADMIN_SECRET;
  const authHeader = req.headers.get("authorization") || "";
  const isAdmin = !!ADMIN_SECRET && authHeader === `Bearer ${ADMIN_SECRET}`;
  // The poster is proven by the session cookie, never by a `poster` string in
  // the body: the poster's wallet is public (FAVOUR11 cold review, finding 8).
  if (!isAdmin) {
    const refusal = ownerRefusal(req, task.poster, Date.now());
    if (refusal) {
      return NextResponse.json({ error: "Unauthorized: only the task poster or admin can modify this task", code: refusal.code }, { status: 403 });
    }
  }


  if (typeof body.onChainId === "number" && typeof body.escrowTxHash === "string") {
    // The POST funding invariants must also hold on this PATCH funding path, or a
    // poster funds around them: (a) one escrow deposit funds exactly one payout,
    // so a funded task must be single-completion (a reopening funded task pays
    // completer #1 and marks #2+ settled against the cached tx for $0); (b) only a
    // USDC task may hold escrow, so points labels never sit on real money.
    if ((task.maxCompletions ?? 1) > 1) {
      return NextResponse.json({ error: "Funded tasks must be single-completion." }, { status: 400 });
    }
    if (task.rewardType === "points") {
      return NextResponse.json({ error: "Only USDC tasks can be funded with escrow." }, { status: 400 });
    }
    // Same server-side funding gate as POST /api/tasks: never trust a
    // client-supplied escrow marker. Without this, a poster (identity is just a
    // public address) could point their own task at ANY funded on-chain escrow
    // id and have the settlement path pay it out. Only store the marker if the
    // on-chain escrow task actually exists and holds a bounty covering this task.
    const funded = await isEscrowTaskFunded(body.onChainId, task.bountyUsdc).catch(() => false);
    if (!funded) {
      return NextResponse.json({ error: "Escrow funding could not be verified on-chain for that task id" }, { status: 400 });
    }
    await setOnChainId(id, body.onChainId, body.escrowTxHash);
    task.onChainId = body.onChainId;
    task.escrowTxHash = body.escrowTxHash;
  }

  let current = task;
  if (body.agentId) {
    const agent = getAgent(body.agentId);
    if (agent) {
      // Only the agent field, onto the row as it is now (finding 4).
      const updated = await setTaskAgent(id, agent);
      if (!updated) return NextResponse.json({ error: "Task not found" }, { status: 404 });
      current = updated;
    }
  }

  return NextResponse.json({ ok: true, task: toApiTask(current, getAuthedAddress(req, Date.now())) });
}
