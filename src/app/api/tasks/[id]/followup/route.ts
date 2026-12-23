import { isRealMoney, hasOnChainEscrow } from "@/lib/reward";
import { NextRequest, NextResponse } from "next/server";
import { getTask, resolveFollowUp, setAttestationHash, markSettled, markSettlementPending } from "@/lib/store";
import { decidedFrom } from "@/lib/claim-epoch";
import { getMessages, scopeToClaim } from "@/lib/messages";
import { claimTag } from "@/lib/claim-epoch";
import { evaluateFollowUp } from "@/lib/ai-chat";
import { postReEvaluationResult } from "@/lib/xmtp";
import { notifyVerified, notifyFlagged } from "@/lib/notifications";
import { postAttestation } from "@/lib/attestation";
import { recordCompletion, recordFailure } from "@/lib/reputation";
import { fireWebhook } from "@/lib/webhooks";
import { releaseEscrow } from "@/lib/escrow";
import { addNotification } from "@/lib/notifications-store";
import { PAYOUT_WAITING_TEXT } from "@/lib/payout-waiting-text";
import { isPayoutWaiting } from "@/lib/server-payouts";
import { broadcastEvent } from "@/lib/sse";
import { recordLatePassHistory } from "@/lib/completions";
import { ownerRefusal, getAuthedAddress } from "@/lib/session";
import { hasPrivateProof } from "@/lib/task-visibility";
import { isHiddenTask, toApiTask } from "@/lib/task-serializer";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const task = await getTask(id);
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }
  // A follow-up can credit reputation and release escrow. Only the signed
  // claimant may request the re-evaluation, regardless of SESSION_ENFORCE.
  // The poster may read the thread but cannot trigger this mutation.
  const refusal = ownerRefusal(req, task.claimant, Date.now());
  if (refusal) return NextResponse.json(refusal, { status: 403 });

  if (task.companyCampaignId && task.rewardType !== "usdc-v2") {
    return NextResponse.json({ error: "Company proofs use the campaign review rule. Follow the review in History, or submit revised proof for a new AI check." }, { status: 409 });
  }
  if (!task.aiFollowUp || task.aiFollowUp.status !== "pending") {
    return NextResponse.json({ error: "No pending follow-up for this task" }, { status: 400 });
  }
  if (!task.proofImageUrl) {
    return NextResponse.json({ error: "No proof image to re-evaluate" }, { status: 400 });
  }
  // Only a favour that is still claimed can be re-evaluated (2026-10-05). An expired
  // or cancelled favour keeps its follow-up pending; stop here, before the model
  // call, the credit and any escrow release.
  if (task.status !== "claimed") {
    return NextResponse.json({ error: "This favour is no longer waiting for a follow-up" }, { status: 400 });
  }

  // Only this claim's thread, never an earlier helper's (round 2 finding 5).
  const messages = scopeToClaim(await getMessages(id), task);
  const followUpIndex = messages.findLastIndex((message) =>
    message.sender === "relay-bot" && !!task.proofSubmissionId && message.followUpProofId === task.proofSubmissionId);
  if (followUpIndex < 0) {
    return NextResponse.json({ error: "This follow-up cannot be matched to the current proof. Please submit your proof again." }, { status: 409 });
  }
  const after = messages.slice(followUpIndex + 1);
  const holder = task.claimant?.toLowerCase();
  const replied = after.some((m) => !!holder && typeof m.sender === "string" && m.sender.toLowerCase() === holder && m.text.trim().length > 0);
  const threadAfterFollowUp = after
    .map(m => `[${m.sender === "relay-bot" ? "RELAY" : m.sender}]: ${m.text}`)
    .join("\n");

  if (!replied) {
    return NextResponse.json({ error: "Please reply to the follow-up question first" }, { status: 400 });
  }

  // Extract all proof images as base64, falling back to single proofImageUrl
  const proofBase64Array: string[] = task.proofImages
    ? task.proofImages.map((url: string) => url.replace(/^data:image\/\w+;base64,/, ""))
    : [task.proofImageUrl!.replace(/^data:image\/\w+;base64,/, "")];

  const result = await evaluateFollowUp(
    task,
    proofBase64Array,
    threadAfterFollowUp,
    {
      reasoning: task.verificationResult?.reasoning || "",
      confidence: task.aiFollowUp.initialConfidence,
    }
  );

  // The re-evaluation did not run. Nothing is applied and the follow-up stays
  // pending, so the helper can try again (FAVOUR13 round 2, finding 10).
  if (result.unavailable) {
    return NextResponse.json({ error: "Re-evaluation is unavailable right now. Nothing was changed. Please try again later.", code: "reevaluation_unavailable" }, { status: 503 });
  }
  // Only onto the proof that was evaluated (FAVOUR12 round 3, finding 3).
  const updated = await resolveFollowUp(id, result, decidedFrom(task));
  // The store refused the verdict (the favour changed while the model was
  // thinking). Nothing was applied, so nothing may be credited or released.
  if (!updated) {
    return NextResponse.json({ error: "This favour changed while it was being re-evaluated. Nothing was applied." }, { status: 409 });
  }
  await postReEvaluationResult(id, claimTag(task), result.verdict, result.reasoning, task.bountyUsdc, result.confidence, task.rewardType);

  if (result.verdict === "pass" && task.claimant) {
    notifyVerified(task.claimant, task.bountyUsdc, task.rewardType).catch(console.error);
    // The CREDIT signal from reward.ts, as verify-proof uses. A FavourPots or V2_1
    // payout is booked once, when its release is confirmed; booking it here too
    // counted it twice (FAVOUR13 round 2, finding 3).
    const followUpIsFunded = isRealMoney(task) && hasOnChainEscrow(task);
    if (task.rewardType !== "usdc-v2") recordCompletion(task.claimant, task.bountyUsdc, result.confidence, undefined, followUpIsFunded).catch(console.error);
    // The person's History row. `task` is the snapshot from before the pass, so it
    // still holds their proof; the store may have reopened and wiped the favour.
    if (updated) await recordLatePassHistory(task).catch(console.error);

    const txHash = hasPrivateProof(task) || hasPrivateProof(updated) ? null : await postAttestation(
      id, task.description, proofBase64Array[0].slice(0, 100), "pass", result.confidence
    ).catch(() => null);
    if (txHash) await setAttestationHash(id, txHash);

    if (task.onChainId !== null) {
      // Await and record settlement (was fire-and-forget: a failed release left
      // the task completed + unsettled + unretryable by the reconcile cron).
      const releaseTx = await releaseEscrow(task.onChainId, task.claimant).catch((err) => {
        console.error("[Escrow] Follow-up release failed:", err);
        return null;
      });
      if (releaseTx) {
        await markSettled(id, releaseTx).catch(console.error);
      } else {
        await markSettlementPending(id).catch(console.error);
        if (await isPayoutWaiting(task)) {
          addNotification({ userId: task.claimant, type: "verified", title: "Payment waiting", body: PAYOUT_WAITING_TEXT, taskId: id }).catch(console.error);
        }
        console.error(`[Escrow] Follow-up release for task ${id} did not settle (onChainId=${task.onChainId}), flagged pendingRelease`);
      }
    }
  } else if (result.verdict === "flag") {
    notifyFlagged(task.poster, task.description).catch(console.error);
  } else if (result.verdict === "fail" && task.claimant) {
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
    verdict: result.verdict,
    confidence: result.confidence,
    timestamp: new Date().toISOString(),
  });

  return NextResponse.json({
    taskId: id,
    verification: result,
    // The allow list, never the stored row (FAVOUR12 round 2, finding 5).
    task: finalTask ? toApiTask(finalTask, getAuthedAddress(req, Date.now())) : null,
  });
}
