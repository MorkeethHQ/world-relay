import { isRealMoney, hasOnChainEscrow } from "@/lib/reward";
import { NextRequest, NextResponse } from "next/server";
import { getTask, posterConfirm, setAttestationHash, markSettled, markSettlementPending } from "@/lib/store";
import { decidedFrom } from "@/lib/claim-epoch";
import { addressMatches, getAuthedAddress } from "@/lib/session";
import { getMessages, scopeToClaim } from "@/lib/messages";
import { claimTag } from "@/lib/claim-epoch";
import { mediateDispute } from "@/lib/ai-chat";
import { postDisputeVerdict } from "@/lib/xmtp";
import { notifyVerified } from "@/lib/notifications";
import { postAttestation } from "@/lib/attestation";
import { recordCompletion, recordFailure } from "@/lib/reputation";
import { fireWebhook } from "@/lib/webhooks";
import { releaseEscrow } from "@/lib/escrow";
import { addNotification } from "@/lib/notifications-store";
import { PAYOUT_WAITING_TEXT } from "@/lib/payout-waiting-text";
import { isPayoutWaiting } from "@/lib/server-payouts";
import { broadcastEvent } from "@/lib/sse";
import { hasPrivateProof, isHiddenTask } from "@/lib/task-visibility";
import { toApiTask } from "@/lib/task-serializer";
import { recordLatePassHistory } from "@/lib/completions";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await req.json();

  const task = await getTask(id);
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }
  if (task.companyCampaignId && task.rewardType !== "usdc-v2") {
    return NextResponse.json({ error: "Company proofs use the campaign review rule. Follow the review in History, or submit revised proof for a new AI check." }, { status: 409 });
  }
  if (task.verificationResult?.verdict !== "flag") {
    return NextResponse.json({ error: "Task not in flagged state" }, { status: 400 });
  }
  // THE POSTER IS WHOEVER THE SESSION SAYS (14 Oct 2026), never the body
  // field, and the session is checked first. Since the task API masks wallets
  // for a viewer without a session, a poster whose cookie had expired sent a
  // public id here and was told "Only poster can request mediation" instead of being asked to sign in
  // again. A doer naming the poster is refused as before (hard gate).
  const actor = getAuthedAddress(req, Date.now());
  if (!actor) {
    return NextResponse.json({ error: "Re-open FAVOUR to sign in again, then this will go through.", code: "reauth_required" }, { status: 401 });
  }
  if (!addressMatches(actor, task.poster)) {
    return NextResponse.json({ error: "Only poster can request mediation" }, { status: 403 });
  }
  const poster = task.poster;

  // A flag can be decided once (2026-10-05). A single-reply favour keeps its
  // "flag" verdict after it is approved, so a second mediation used to run the
  // model again and credit the person again. Stop before the model call.
  if (task.status !== "claimed") {
    return NextResponse.json({ error: "This proof has already been decided" }, { status: 400 });
  }

  // Only this claim's thread, never an earlier helper's (round 2 finding 5).
  const messages = scopeToClaim(await getMessages(id), task);
  const threadHistory = messages
    .map(m => `[${m.sender === "relay-bot" ? "RELAY" : m.sender}]: ${m.text}`)
    .join("\n");

  // Extract all proof images as base64, falling back to single proofImageUrl
  const proofBase64Array: string[] | null = task.proofImages
    ? task.proofImages.map((url: string) => url.replace(/^data:image\/\w+;base64,/, ""))
    : task.proofImageUrl
      ? [task.proofImageUrl.replace(/^data:image\/\w+;base64,/, "")]
      : null;

  const verdict = await mediateDispute(task, proofBase64Array, threadHistory);
  // The mediation did not run. That is not a decline: nothing is posted,
  // applied, credited or counted against the helper, and the proof stays.
  if (verdict.unavailable) {
    return NextResponse.json({ error: "Mediation is unavailable right now. Nothing was changed. Please try again later.", code: "mediation_unavailable" }, { status: 503 });
  }

  // Only onto the proof that was mediated (FAVOUR12 round 3, finding 3), in
  // the claim it was mediated in (FAVOUR14).
  const updated = await posterConfirm(id, verdict.approved, decidedFrom(task));
  // The store refused the verdict (the favour changed while the model was
  // mediating). Nothing was applied, so nothing may be credited or released,
  // and no verdict is posted.
  if (!updated) {
    return NextResponse.json({ error: "This favour changed while it was being mediated. Nothing was applied." }, { status: 409 });
  }
  await postDisputeVerdict(id, claimTag(task), verdict.approved, verdict.reasoning, task.bountyUsdc, verdict.confidence, task.rewardType);

  if (verdict.approved && task.claimant) {
    notifyVerified(task.claimant, task.bountyUsdc, task.rewardType).catch(console.error);
    // The CREDIT signal from reward.ts, as verify-proof uses. A FavourPots or V2_1
    // payout is booked once, when its release is confirmed; booking it here too
    // counted it twice (FAVOUR13 round 2, finding 3).
    const disputeIsFunded = isRealMoney(task) && hasOnChainEscrow(task);
    if (task.rewardType !== "usdc-v2") recordCompletion(task.claimant, task.bountyUsdc, verdict.confidence, undefined, disputeIsFunded).catch(console.error);
    // The person's History row, from the snapshot taken before the verdict was applied.
    if (updated) await recordLatePassHistory(task).catch(console.error);

    if (proofBase64Array && !hasPrivateProof(task) && !hasPrivateProof(updated)) {
      const txHash = await postAttestation(
        id, task.description, proofBase64Array[0].slice(0, 100), "pass", verdict.confidence
      ).catch(() => null);
      if (txHash) await setAttestationHash(id, txHash);
    }

    if (task.onChainId !== null) {
      // Await and record settlement (was fire-and-forget: a failed release left
      // the task completed + unsettled + unretryable by the reconcile cron).
      const releaseTx = await releaseEscrow(task.onChainId, task.claimant).catch((err) => {
        console.error("[Escrow] Dispute release failed:", err);
        return null;
      });
      if (releaseTx) {
        await markSettled(id, releaseTx).catch(console.error);
      } else {
        await markSettlementPending(id).catch(console.error);
        if (await isPayoutWaiting(task)) {
          addNotification({ userId: task.claimant, type: "verified", title: "Payment waiting", body: PAYOUT_WAITING_TEXT, taskId: id }).catch(console.error);
        }
        console.error(`[Escrow] Dispute release for task ${id} did not settle (onChainId=${task.onChainId}), flagged pendingRelease`);
      }
    }
  } else if (!verdict.approved && task.claimant) {
    recordFailure(task.claimant).catch(console.error);
  }

  // Fire webhook callback if registered
  const finalTask = await getTask(id);
  if (finalTask) {
    fireWebhook(finalTask).catch(console.error);
  }

  if (finalTask && !isHiddenTask(task) && !isHiddenTask(finalTask)) await broadcastEvent("task:verified", {
    taskId: id,
    description: task.description.slice(0, 60),
    location: task.location,
    bountyUsdc: task.bountyUsdc,
    status: finalTask?.status || "completed",
    agentName: task.agent?.name,
    verdict: verdict.approved ? "pass" : "fail",
    confidence: verdict.confidence,
    timestamp: new Date().toISOString(),
  });

  return NextResponse.json({
    taskId: id,
    dispute: verdict,
    task: finalTask ? toApiTask(finalTask, actor) : null,
  });
}
