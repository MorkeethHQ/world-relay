import type { Task } from "@/lib/types";

// done: a payout is recorded. held: funded, closed, nothing paid or refunded yet.
// refunded: the USDC went back to the funder. closed: it closed before any funding.
export type SimplePaymentStep = "accept" | "fund" | "prove" | "pay" | "done" | "held" | "refunded" | "closed" | "wait";

/**
 * One visible next step for a paid favour. The escrow contract still provides
 * the safety, but a person should never have to understand the contract state
 * machine to know what to do next.
 */
export function simplePaymentStep(
  task: Pick<Task, "rewardType" | "poster" | "claimant" | "status" | "escrowTxHash" | "settlementTx" | "escrowV2RefundTx" | "pendingRelease">,
  viewer: string | null,
): SimplePaymentStep | null {
  if (task.rewardType !== "usdc-v2") return null;
  if (task.settlementTx) return "done";
  if (task.escrowV2RefundTx) return "refunded";
  // A pass marks a paid favour completed while the USDC is still in escrow: the
  // poster's release moves it. That is not "done" until a payout is recorded
  // (FAVOUR13 cold review round 1, finding 1). Funded and no payout or refund
  // means the money is still held, whatever pendingRelease says.
  const passedAndHeld = task.status === "completed" && !!task.escrowTxHash;
  const closed = task.status === "expired" || task.status === "cancelled" || task.status === "failed";
  // FAVOUR18: a closed favour that still holds USDC is not settled. The funder
  // reclaims it after the escrow deadline; until then the money is held.
  if (closed) return task.escrowTxHash ? "held" : "closed";
  if (task.status === "completed" && !passedAndHeld) return "done";

  const me = viewer?.toLowerCase() ?? null;
  const poster = task.poster.toLowerCase();
  const claimant = task.claimant?.toLowerCase() ?? null;

  if (me && me === poster) {
    if (task.status === "claimed" && claimant && !task.escrowTxHash) return "fund";
    if (task.escrowTxHash && (task.pendingRelease || passedAndHeld)) return "pay";
    return "wait";
  }

  if (me && claimant && me === claimant) {
    if (!task.escrowTxHash) return "wait";
    if (task.pendingRelease || passedAndHeld) return "wait";
    return task.status === "claimed" ? "prove" : "wait";
  }

  // A signed-out visitor who opened a shared link is offered accept; the button
  // signs them in first (FAVOUR18).
  if (task.status === "open") return "accept";
  return "wait";
}

/**
 * FAVOUR18 cold review, finding 1. A closed favour's money story must come from
 * the chain, not only the task row: a deposit can confirm after the app stopped
 * waiting, and a refund can land without being booked. `chain` is the escrow
 * record from GET /api/escrow-v2 (null = no escrow on chain), "loading" while
 * it is read, or "failed" when it could not be read.
 *
 *   none     no escrow on chain: no money moved
 *   held     funded on chain, before its deadline
 *   reclaim  funded on chain, deadline passed: the funder can take it back
 *   refunded the chain or the row says refunded
 *   check    anything else: say we cannot tell, and point at the payment page
 *   loading  still reading
 */
export type ClosedMoney = "none" | "held" | "reclaim" | "refunded" | "check" | "loading";
export type ChainEscrow = { status: number; refundable: boolean; deadline: string } | null | "loading" | "failed";

export function closedMoney(step: SimplePaymentStep | null, chain: ChainEscrow): ClosedMoney | null {
  if (step === "refunded") return "refunded";
  if (step !== "held" && step !== "closed") return null;
  if (chain === "loading") return "loading";
  if (chain === "failed") return "check";
  if (chain === null) return step === "closed" ? "none" : "check";
  if (chain.status === 3) return "refunded";
  if (chain.status === 1) return chain.refundable ? "reclaim" : "held";
  return "check";
}
