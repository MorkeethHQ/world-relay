import type { Task } from "./types";

// ONE CLAIM EPOCH (FAVOUR14, 8 Dec 2026). The proof a caller looked at: its
// holder, the claim it was made in, and its id. A decision, verdict or
// follow-up carries it, and the store applies it only while all three are
// still the ones on the row. Kept out of store.ts so routes can build one
// without importing storage.
export type DecidedProof = { claimant: string | null; claimId: string | null; proofSubmissionId: string | null };

export function decidedFrom(task: Pick<Task, "claimant" | "claimId" | "proofSubmissionId">): DecidedProof {
  return { claimant: task.claimant, claimId: task.claimId ?? null, proofSubmissionId: task.proofSubmissionId ?? null };
}

export function proofWriteExpectation(task: Task) {
  return {
    status: task.status,
    claimId: task.claimId ?? null,
    previousProof: { ...decidedFrom(task), resetId: task.proofResetId },
  };
}

export function hasAcceptedProof(task: Pick<Task, "status" | "claimant" | "verificationResult">): boolean {
  return !!task.claimant && task.status === "completed" && task.verificationResult?.verdict === "pass";
}

export function hasPaymentApproval(task: Task): boolean {
  const approved = task.paymentClaim;
  return !!approved && !!approved.proofSubmissionId && hasAcceptedProof(task) &&
    approved.proofSubmissionId === task.proofSubmissionId &&
    approved.claimId === (task.claimId ?? null) &&
    approved.recipient.toLowerCase() === task.claimant?.toLowerCase();
}

// What a message writer passes (lib/messages): the claim the message is about,
// SHARED, or a wallet-scoped tag for new messages on a legacy claim. Always taken from the row the
// writer read when it decided to write, never looked up at write time: a late
// write must land in the claim it was about, not in whoever holds the favour by then.
export type ClaimTag = string | null;
export const SHARED = "shared";

// The tag for a message about the row as read: the claim held, or SHARED when
// nobody holds the favour (the creation briefing, a poster note while open).
export function claimTag(task: Pick<Task, "claimant" | "claimId">): ClaimTag {
  if (!task.claimant) return SHARED;
  return task.claimId ?? `legacy:${task.claimant.toLowerCase()}`;
}

export function hasEscrowBinding(task: Pick<Task, "escrowV2Version" | "escrowV2Address">): boolean {
  return [2, 3, 4].includes(task.escrowV2Version ?? 0) && /^0x[0-9a-f]{40}$/i.test(task.escrowV2Address ?? "");
}

// A funded v2/v3 escrow, neither released nor refunded. It pays the wallet
// bound at fund time and nobody else, so only that wallet may take the favour.
export function boundEscrowOpen(task: Pick<Task, "rewardType" | "escrowTxHash" | "escrowV2Address" | "escrowV2Version" | "settlementTx" | "escrowV2RefundTx">): boolean {
  return task.rewardType === "usdc-v2" && !!task.escrowTxHash && !!task.escrowV2Address &&
    (task.escrowV2Version === 2 || task.escrowV2Version === 3) &&
    !task.settlementTx && !task.escrowV2RefundTx;
}
