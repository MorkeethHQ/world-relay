import { NextResponse } from "next/server";
import { findEscrowV2EventTx, verifyEscrowV2Receipt, ESCROW_V2_EVENT_RELEASED, EscrowV2Status, getEscrowV2Record, usdToUnits } from "@/lib/escrow-v2";
import { getTask, markEscrowV2Settled, recordUnmatchedEscrowPayout } from "@/lib/store";
import { hasPaymentApproval } from "@/lib/claim-epoch";
import { recordCompletion, getReputation } from "@/lib/reputation";
import { recordFavourCompleted, completionPointsFor } from "@/lib/proof-of-favour";
import { notifyPaymentReleased } from "@/lib/notifications";
import { addNotification } from "@/lib/notifications-store";
import { trackEvent } from "@/lib/track";
import type { Task } from "@/lib/types";

export async function reconcileBoundRelease(task: Task, txHash?: string) {
  const taskId = task.id;
  if (task.rewardType !== "usdc-v2" || !task.escrowV2Address) {
    return NextResponse.json({ error: "Not a funded escrow-v2 task" }, { status: 400 });
  }
  if (task.settlementTx) {
    return NextResponse.json({ released: true, already: true });
  }
  const address = task.escrowV2Address as `0x${string}`;
  const record = await getEscrowV2Record(taskId, address);
  if (!record || record.status !== EscrowV2Status.Released ||
      record.funder.toLowerCase() !== task.poster.toLowerCase()) {
    return NextResponse.json({ released: false, error: "Chain does not show Released" }, { status: 409 });
  }
  let confirmedTx = await findEscrowV2EventTx(taskId, ESCROW_V2_EVENT_RELEASED, address);
  if (!confirmedTx && txHash && (await verifyEscrowV2Receipt(txHash, ESCROW_V2_EVENT_RELEASED, taskId, address))) {
    confirmedTx = txHash;
  }
  if (!confirmedTx) {
    return NextResponse.json({ released: false, error: "Could not corroborate the release transaction yet — try again shortly" }, { status: 409 });
  }
  const paidUsdc = Number(record.amount) / 1_000_000;
  const updated = hasPaymentApproval(task) && task.claimant?.toLowerCase() === record.recipient.toLowerCase() &&
    record.amount === usdToUnits(task.bountyUsdc)
    ? await markEscrowV2Settled(task, confirmedTx, paidUsdc)
    : null;
  if (!updated) {
    const latest = await getTask(taskId);
    if (latest?.settlementTx === confirmedTx) return NextResponse.json({ released: true, already: true });
    await recordUnmatchedEscrowPayout(task, confirmedTx, record.recipient, paidUsdc);
    return NextResponse.json({ released: false, error: "The chain shows payment. The app could not match it to an accepted proof and needs to reconcile it." }, { status: 409 });
  }
  if (updated && task.claimant) {
    // Book the dollars HERE and only here (see reward.ts: hasOnChainEscrow
    // stays false for v2, so the AI proof-pass path cannot double-book).
    recordCompletion(
      task.claimant,
      paidUsdc,
      task.verificationResult?.confidence ?? 0.75,
      task.claimantVerification || undefined,
      true
    ).catch(console.error);
    getReputation(task.claimant)
      .then((rep) =>
        recordFavourCompleted(
          task.claimant!,
          rep.currentStreak,
          completionPointsFor(task.rewardType, task.bountyUsdc)
        )
      )
      .catch(console.error);
    notifyPaymentReleased(task.claimant, paidUsdc).catch(console.error);
    addNotification({
      userId: task.claimant,
      type: "payment_released",
      title: "Payment released!",
      body: `$${paidUsdc} USDC sent to your wallet.`,
      taskId,
    }).catch(console.error);
  }
  trackEvent("escrow_v2_released", { taskId, bounty: paidUsdc }).catch(() => {});
  return NextResponse.json({ released: !!updated });
}
