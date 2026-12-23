import { readRefundAttempt, reserveRefundAttempt, refundSubmissionHashes, saveRefundHash } from "@/lib/escrow-refund-attempt";
import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import {
  FAVOUR_POTS_DISCLOSURE,
  FAVOUR_POTS_VERSION,
  FavourStatus,
  EVENT_FAVOUR_FUNDED,
  EVENT_FAVOUR_RELEASED,
  EVENT_FAVOUR_REFUNDED,
  buildFundFavourTx,
  buildRefundFavourTx,
  buildReleaseFavourTx,
  currentFeeBps,
  favourIdFor,
  favourRefundRetryReady,
  favourPotsAddress,
  feeLine,
  findPotsEventTx,
  getFavourRecord,
  minFavourUnits,
  newFundingRailVersion,
  operatorAddress,
  readFavourPayout,
  serverRefundFavour,
  serverReleaseFavour,
  splitFee,
  verifyPotsReceipt,
  withdrawFeesBestEffort,
} from "@/lib/favour-pots";
import { escrowV2DeadlineFor, escrowV2MaxConcurrent, usdToUnits } from "@/lib/escrow-v2";
import { reserveEscrowFundingTargets } from "@/lib/escrow-funding-intent";
import { USDC_ADDRESS } from "@/lib/contracts";
import { decidedFrom, hasPaymentApproval } from "@/lib/claim-epoch";
import { getTask, lockPaymentClaim, recordUnmatchedEscrowPayout, markEscrowV2Funded, markEscrowV2Refunded, markEscrowV2Settled } from "@/lib/store";
import { ownerRefusal, getAuthedAddress } from "@/lib/session";
import { recordCompletion, getReputation } from "@/lib/reputation";
import { recordFavourCompleted, completionPointsFor } from "@/lib/proof-of-favour";
import { notifyPaymentReleased } from "@/lib/notifications";
import { addNotification } from "@/lib/notifications-store";
import { trackEvent } from "@/lib/track";
import type { Task } from "@/lib/types";
import { listForPerson, NEEDS_PERSON_SET } from "@/lib/needs-person";
import { PAYOUT_WAITING_TEXT } from "@/lib/payout-waiting-text";
import { getRedis } from "@/lib/redis";
import { endWaitAfterReturn, tellPosterReturned } from "@/lib/money-returned";
import { parkPayout, serverPayoutsOpen, unparkPayout } from "@/lib/server-payouts";

/**
 * FavourPots (rail version 4) branch of /api/escrow-v2.
 *
 * Which tasks come here: a task PINNED to version 4, or an unfunded usdc-v2 task while new
 * fundings go to FavourPots (newFundingRailVersion() === 4). A task pinned to version 3 (V2_1)
 * never reaches this file, so every old escrow keeps its exact V2_1 behaviour.
 *
 * Same trust model as V2_1: prepare-* only builds; verify-* changes the task only after the chain
 * record AND an event log for this favour id agree.
 */

const stalePayment = "The helper on this favour changed. Reload before paying.";

const isWallet = (a: unknown): a is `0x${string}` => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

export function isV4Task(task: Task | undefined | null): boolean {
  if (!task || task.rewardType !== "usdc-v2") return false;
  if (task.escrowV2Version != null) return task.escrowV2Version === FAVOUR_POTS_VERSION;
  // Unfunded: follows the rail new fundings go to.
  return !task.escrowTxHash && newFundingRailVersion() === FAVOUR_POTS_VERSION;
}

function idFor(task: Task): `0x${string}` | null {
  return isWallet(task.poster) ? favourIdFor(task.poster, task.id) : null;
}

function addressFor(task: Task): `0x${string}` {
  return (task.escrowV2Address as `0x${string}` | null) ?? favourPotsAddress();
}

function adminOk(secret: unknown): boolean {
  const s = process.env.ADMIN_SECRET;
  if (!s || typeof secret !== "string") return false;
  const a = Buffer.from(secret);
  const b = Buffer.from(s);
  return a.length === b.length && timingSafeEqual(a, b);
}

function matchesRefundDeposit(task: Task, record: NonNullable<Awaited<ReturnType<typeof getFavourRecord>>>): boolean {
  return record.funder.toLowerCase() === task.poster.toLowerCase() &&
    record.amount === usdToUnits(task.bountyUsdc) && record.token.toLowerCase() === USDC_ADDRESS.toLowerCase();
}

/** Books a verified payout exactly once (same side effects as the V2_1 release). */
async function bookRelease(task: Task, txHash: string, id: `0x${string}`, gross: bigint, feeBps: number, withdrawFees: boolean) {
  const payout = await readFavourPayout(txHash, id, addressFor(task));
  const expected = splitFee(gross, feeBps);
  if (!payout) return null;
  const paidUsdc = Number(payout.net) / 1_000_000;
  const updated = hasPaymentApproval(task) && payout.recipient.toLowerCase() === task.claimant?.toLowerCase() &&
    gross === usdToUnits(task.bountyUsdc) && payout.net === expected.net && payout.fee === expected.fee
    ? await markEscrowV2Settled(task, txHash, paidUsdc)
    : null;
  if (!updated) {
    const latest = await getTask(task.id);
    if (latest?.settlementTx === txHash) return latest;
    await recordUnmatchedEscrowPayout(task, txHash, payout.recipient, paidUsdc);
    return null;
  }
  if (updated && task.claimant) {
    recordCompletion(task.claimant, paidUsdc, task.verificationResult?.confidence ?? 0.75, task.claimantVerification || undefined, true).catch(console.error);
    getReputation(task.claimant)
      .then((rep) => recordFavourCompleted(task.claimant!, rep.currentStreak, completionPointsFor(task.rewardType, task.bountyUsdc)))
      .catch(console.error);
    notifyPaymentReleased(task.claimant, paidUsdc).catch(console.error);
    addNotification({
      userId: task.claimant,
      type: "payment_released",
      title: "Payment released!",
      body: `USDC for "${task.description.slice(0, 40)}..." was sent to your wallet.`,
      taskId: task.id,
    }).catch(console.error);
  }
  if (withdrawFees) withdrawFeesBestEffort(addressFor(task)).catch(() => {});
  trackEvent("favour_pots_released", { taskId: task.id, bounty: paidUsdc }).catch(() => {});
  return updated;
}

/** GET ?taskId= state for a version-4 task, same shape as V2_1 plus the fee. */
export async function v4State(req: NextRequest, task: Task, recoveringBinding = false) {
  const id = idFor(task);
  const address = addressFor(task);
  const rec = id ? await getFavourRecord(id, address) : null;
  if (recoveringBinding && (!rec || rec.status === FavourStatus.None || !matchesRefundDeposit(task, rec))) {
    return NextResponse.json({ error: "Escrow binding requires reconciliation before this operation." }, { status: 409 });
  }
  const nowS = BigInt(Math.floor(Date.now() / 1000));
  const feeBps = rec && rec.status !== FavourStatus.None ? rec.feeBps : await currentFeeBps(address);
  const gross = rec && rec.status !== FavourStatus.None ? rec.amount : usdToUnits(task.bountyUsdc);
  const me = getAuthedAddress(req, Date.now())?.toLowerCase();
  const party = !!me && [task.poster, task.claimant].some((w) => typeof w === "string" && w.toLowerCase() === me);
  // Once a favour is paid or refunded, a guest or unrelated session sees the
  // status only. The fee split, the exact amount and the slot stay with the parties.
  // Fail closed: a failed chain read (rec null) or a booked receipt counts as settled.
  const settled = !rec || rec.status === FavourStatus.Released || rec.status === FavourStatus.Refunded ||
    !!task.settlementTx || !!task.escrowV2RefundTx;
  const showSettlement = party || !settled;
  return NextResponse.json({
    rail: FAVOUR_POTS_VERSION,
    ...(party && task.settlementTx && rec?.status === FavourStatus.Released && task.escrowV2PaidUsdc != null ? { paidUsdc: task.escrowV2PaidUsdc } : {}),
    ...(showSettlement
      ? {
          address,
          favourId: id,
          feeBps,
          feeLine: feeLine(gross, feeBps),
          netToHelper: splitFee(gross, feeBps).net.toString(),
        }
      : {}),
    disclosure: FAVOUR_POTS_DISCLOSURE,
    // FAVOUR18 cold review R2-1: getFavourRecord returns null when the chain read
    // fails. Say so, so no screen reads a failed read as "no money moved".
    ...(id && !rec ? { readFailed: true } : {}),
    record:
      rec && rec.status !== FavourStatus.None
        ? {
            ...(party ? { funder: rec.funder, recipient: task.claimant ?? null } : {}),
            ...(showSettlement ? { amount: rec.amount.toString() } : {}),
            deadline: rec.deadline.toString(),
            status: rec.status,
            refundable: rec.status === FavourStatus.Funded && nowS > rec.deadline,
          }
        : null,
  }, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
}

export async function handleV4(
  req: NextRequest,
  action: string,
  task: Task,
  body: { poster?: string; txHash?: string; secret?: string; recipient?: string; proofSubmissionId?: string | null }
): Promise<NextResponse> {
  const id = idFor(task);
  const address = addressFor(task);
  const { poster, txHash } = body;

  switch (action) {
    // Poster funds the favour from their own wallet. Unlike V2_1, no helper is needed yet:
    // the helper is chosen at release. Allowed while open or claimed.
    case "prepare-fund": {
      if (!poster || poster !== task.poster || !id) {
        return NextResponse.json({ error: "Only the poster can fund" }, { status: 403 });
      }
      const authErr = ownerRefusal(req, poster, Date.now());
      if (authErr) return NextResponse.json(authErr, { status: 403 });
      if (task.status !== "open" && task.status !== "claimed") {
        return NextResponse.json({ error: "This favour can no longer be funded" }, { status: 400 });
      }
      if (task.escrowTxHash) return NextResponse.json({ error: "Already funded" }, { status: 409 });
      const releaser = operatorAddress();
      if (!releaser) return NextResponse.json({ error: "Payments are not configured on this server" }, { status: 503 });
      const existing = await getFavourRecord(id, address);
      if (!existing) return NextResponse.json({ error: "Could not check escrow contract" }, { status: 503 });
      if (existing.status !== FavourStatus.None) {
        return NextResponse.json({ error: "Escrow slot already used on-chain" }, { status: 409 });
      }
      const amount = usdToUnits(task.bountyUsdc);
      if (amount < minFavourUnits()) {
        return NextResponse.json({ error: "The minimum is 0.10 USDC" }, { status: 400 });
      }
      const deadline = escrowV2DeadlineFor(task.deadline);
      try {
        const reserved = await reserveEscrowFundingTargets(task.poster, [task.id], { address, version: FAVOUR_POTS_VERSION }, escrowV2MaxConcurrent());
        if (reserved === "cap") return NextResponse.json({ error: "Settle an outstanding favour before funding another." }, { status: 429 });
        if (reserved === "conflict") {
          return NextResponse.json({ error: "Funding was already prepared for another contract. Reload before continuing." }, { status: 409 });
        }
      } catch { return NextResponse.json({ error: "Could not check outstanding payments or save funding target" }, { status: 503 }); }
      const feeBps = await currentFeeBps(address);
      trackEvent("favour_pots_prepare_fund", { taskId: task.id, bounty: task.bountyUsdc }).catch(() => {});
      return NextResponse.json({
        rail: FAVOUR_POTS_VERSION,
        payload: buildFundFavourTx(task.id, amount, deadline, releaser, address),
        contract: address,
        favourId: id,
        amount: amount.toString(),
        deadline: deadline.toString(),
        feeBps,
        feeLine: feeLine(amount, feeBps),
        disclosure: FAVOUR_POTS_DISCLOSURE,
      });
    }

    case "verify-funded": {
      if (task.escrowTxHash && task.escrowV2Address) return NextResponse.json({ funded: true, already: true });
      if (!id) return NextResponse.json({ funded: false, error: "Poster has no wallet" }, { status: 400 });
      const rec = await getFavourRecord(id, address);
      const releaser = operatorAddress();
      const ok =
        !!rec &&
        rec.status === FavourStatus.Funded &&
        rec.funder.toLowerCase() === task.poster.toLowerCase() &&
        rec.amount === usdToUnits(task.bountyUsdc) &&
        rec.token.toLowerCase() === USDC_ADDRESS.toLowerCase() &&
        (!releaser || rec.releaser.toLowerCase() === releaser.toLowerCase());
      if (!ok) return NextResponse.json({ funded: false, error: "On-chain state does not match" }, { status: 409 });
      let confirmed = await findPotsEventTx(EVENT_FAVOUR_FUNDED, id, address);
      if (!confirmed && txHash && (await verifyPotsReceipt(txHash, EVENT_FAVOUR_FUNDED, id, address))) confirmed = txHash;
      if (!confirmed) {
        return NextResponse.json({ funded: false, error: "Could not corroborate the funding transaction yet, try again shortly" }, { status: 409 });
      }
      const updated = await markEscrowV2Funded(task.id, {
        contractAddress: address,
        version: FAVOUR_POTS_VERSION,
        fundTxHash: confirmed,
      });
      trackEvent("favour_pots_funded", { taskId: task.id, bounty: task.bountyUsdc }).catch(() => {});
      if (task.claimant) {
        addNotification({
          userId: task.claimant,
          type: "task_claimed",
          title: "Favour funded!",
          body: `$${task.bountyUsdc} USDC is waiting on-chain for "${task.description.slice(0, 40)}...".`,
          taskId: task.id,
        }).catch(console.error);
      }
      return NextResponse.json({ funded: !!updated });
    }

    // Poster pays the helper (the claimant) from their own wallet.
    case "prepare-release": {
      if (!task.escrowV2Address || !id) return NextResponse.json({ error: "Not a funded favour" }, { status: 400 });
      if (!poster || poster !== task.poster) return NextResponse.json({ error: "Only the poster can release" }, { status: 403 });
      const authErr = ownerRefusal(req, poster, Date.now());
      if (authErr) return NextResponse.json(authErr, { status: 403 });
      if (!isWallet(task.claimant)) return NextResponse.json({ error: "Nobody has done this favour yet" }, { status: 400 });
      // The poster names the helper whose work they looked at. If someone else
      // holds the favour now, nothing is prepared (FAVOUR14 round 1, finding 1).
      if (!isWallet(body.recipient) || body.recipient.toLowerCase() !== task.claimant.toLowerCase() ||
          body.proofSubmissionId !== (task.proofSubmissionId ?? null)) {
        return NextResponse.json({ error: stalePayment }, { status: 409 });
      }
      const rec = await getFavourRecord(id, address);
      if (!rec || rec.status !== FavourStatus.Funded || !matchesRefundDeposit(task, rec)) {
        return NextResponse.json({ error: "Escrow is not in a releasable state" }, { status: 409 });
      }
      // The payment names this claim's helper, and from now on no decline can
      // hand the favour to someone else (FAVOUR13 review, finding 2).
      const locked = await lockPaymentClaim(task.id, decidedFrom(task), task);
      if (!locked || !isWallet(locked.claimant)) return NextResponse.json({ error: stalePayment }, { status: 409 });
      return NextResponse.json({
        rail: FAVOUR_POTS_VERSION,
        payload: buildReleaseFavourTx(id, locked.claimant, address),
        recipient: locked.claimant,
        amount: rec.amount.toString(),
        feeLine: feeLine(rec.amount, rec.feeBps),
      });
    }

    // Admin or FAVOUR review: the server key releases as the releaser the poster named.
    case "review-release": {
      if (!adminOk(body.secret)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      if (!task.escrowV2Address || !id) return NextResponse.json({ error: "Not a funded favour" }, { status: 400 });
      if (!isWallet(task.claimant)) return NextResponse.json({ error: "Nobody has done this favour yet" }, { status: 400 });
      const rec = await getFavourRecord(id, address);
      if (!rec || rec.status !== FavourStatus.Funded || !matchesRefundDeposit(task, rec)) {
        return NextResponse.json({ error: "Escrow is not in a releasable state" }, { status: 409 });
      }
      if (body.proofSubmissionId !== (task.proofSubmissionId ?? null)) return NextResponse.json({ error: stalePayment }, { status: 409 });
      const locked = await lockPaymentClaim(task.id, decidedFrom(task), task);
      if (!locked || !isWallet(locked.claimant)) return NextResponse.json({ error: stalePayment }, { status: 409 });
      // Paused: the approval is saved and the hourly job sends it once payouts open.
      if (!await serverPayoutsOpen({ ref: `pots:${task.id}`, to: locked.claimant, units: rec.amount })) {
        if (!await parkPayout(`pots:${task.id}`, { proofSubmissionId: task.proofSubmissionId })) {
          return NextResponse.json({ released: false, error: "Payouts are paused and this one could not be saved. Try again." }, { status: 503 });
        }
        addNotification({ userId: locked.claimant, type: "verified", title: "Payment waiting", body: PAYOUT_WAITING_TEXT, taskId: task.id }).catch(console.error);
        return NextResponse.json({ released: false, waiting: true, message: "Payouts are paused. This payment is listed and goes out once when they open." }, { status: 202 });
      }
      const hash = await serverReleaseFavour(id, locked.claimant, address, { ref: `pots:${task.id}`, units: rec.amount });
      await unparkPayout(`pots:${task.id}`);
      const updated = await bookRelease(locked, hash, id, rec.amount, rec.feeBps, true);
      return NextResponse.json({ released: !!updated, txHash: hash }, { status: updated ? 200 : 409 });
    }

    case "verify-released": {
      return reconcileV4Release(task, txHash, true);
    }

    case "prepare-refund": {
      if (!task.escrowV2Address || !id) return NextResponse.json({ error: "Not a funded favour" }, { status: 400 });
      const rec = await getFavourRecord(id, address);
      const nowS = BigInt(Math.floor(Date.now() / 1000));
      if (!rec || rec.status !== FavourStatus.Funded || nowS <= rec.deadline ||
          (!task.escrowTxHash && !matchesRefundDeposit(task, rec))) {
        return NextResponse.json({ error: "Escrow is not refundable yet" }, { status: 409 });
      }
      return NextResponse.json({ rail: FAVOUR_POTS_VERSION, payload: buildRefundFavourTx(id, address), amount: rec.amount.toString() });
    }

    case "verify-refunded": {
      if (!task.escrowV2Address || !id) return NextResponse.json({ error: "Not a funded favour" }, { status: 400 });
      if (task.escrowV2RefundTx) return NextResponse.json({ refunded: true, already: true });
      const rec = await getFavourRecord(id, address);
      if (!rec || rec.status !== FavourStatus.Refunded ||
          (!task.escrowTxHash && !matchesRefundDeposit(task, rec))) {
        return NextResponse.json({ refunded: false, error: "Chain does not show Refunded" }, { status: 409 });
      }
      let confirmed = await findPotsEventTx(EVENT_FAVOUR_REFUNDED, id, address);
      if (!confirmed && txHash && (await verifyPotsReceipt(txHash, EVENT_FAVOUR_REFUNDED, id, address))) confirmed = txHash;
      if (!confirmed) {
        return NextResponse.json({ refunded: false, error: "Could not corroborate the refund transaction yet, try again shortly" }, { status: 409 });
      }
      const updated = await markEscrowV2Refunded(task, confirmed);
      if (!updated) return NextResponse.json({ refunded: false });
      trackEvent("favour_pots_refunded", { taskId: task.id, bounty: task.bountyUsdc }).catch(() => {});
      await tellPosterReturned(task);
      await endWaitAfterReturn(task);
      return NextResponse.json({ refunded: !!updated });
    }

    case "refund-expired": {
      const auth = req.headers.get("authorization");
      if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
        return NextResponse.json({ error: "unauthorized" }, { status: 401 });
      }
      const result = await refundExpiredV4(task);
      if (!result) return NextResponse.json({ refunded: false, txHash: null });
      const saved = await markEscrowV2Refunded(task, result.txHash);
      if (saved) await endWaitAfterReturn(task);
      return NextResponse.json({ refunded: !!saved, txHash: saved ? result.txHash : null });
    }

    default:
      return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }
}

export async function reconcileV4Release(task: Task, txHash?: string, withdrawFees = false) {
  const id = idFor(task);
  const address = addressFor(task);
  if (!task.escrowV2Address || !id) return NextResponse.json({ error: "Not a funded favour" }, { status: 400 });
  if (task.settlementTx) return NextResponse.json({ released: true, already: true });
  const rec = await getFavourRecord(id, address);
  if (!rec || rec.status !== FavourStatus.Released ||
      rec.funder.toLowerCase() !== task.poster.toLowerCase() || rec.token.toLowerCase() !== USDC_ADDRESS.toLowerCase()) {
    return NextResponse.json({ released: false, error: "Chain does not show Released" }, { status: 409 });
  }
  let confirmed = await findPotsEventTx(EVENT_FAVOUR_RELEASED, id, address);
  if (!confirmed && txHash && (await verifyPotsReceipt(txHash, EVENT_FAVOUR_RELEASED, id, address))) confirmed = txHash;
  if (!confirmed) {
    return NextResponse.json({ released: false, error: "Could not corroborate the release transaction yet, try again shortly" }, { status: 409 });
  }
  const updated = await bookRelease(task, confirmed, id, rec.amount, rec.feeBps, withdrawFees);
  return NextResponse.json(updated ? { released: true } : { released: false, error: "The chain shows payment. The app could not match it to an accepted proof and needs to reconcile it." }, { status: updated ? 200 : 409 });
}

/** Sends one operator release the pause held. Call it only while payouts are open, or open for this one. */
export async function payWaitingRelease(taskId: string, proofSubmissionId: unknown): Promise<boolean> {
  const ref = `pots:${taskId}`;
  const task = await getTask(taskId);
  if (task?.settlementTx) { await unparkPayout(ref); return true; }
  if (task?.escrowV2RefundTx) { await endWaitAfterReturn(task); return false; }
  const id = task && idFor(task);
  const rec = task && id ? await getFavourRecord(id, addressFor(task)) : null;
  if (task && id && !rec) return false; // the chain could not be read: keep it waiting
  if (task && id && rec?.status === FavourStatus.Released) {
    // An earlier send landed and its reply was lost, or the poster paid.
    const booked = (await reconcileV4Release(task, undefined, true)).ok;
    if (booked) {
      await unparkPayout(ref);
      await getRedis()?.srem(NEEDS_PERSON_SET, `release:${taskId}`);
    }
    return booked;
  }
  if (task && rec?.status === FavourStatus.Refunded) {
    const refund = await refundExpiredV4(task, { bookOnly: true });
    if (refund && await markEscrowV2Refunded(task, refund.txHash)) await tellPosterReturned(task);
    await endWaitAfterReturn(task);
    return false;
  }
  const locked = task && rec?.status === FavourStatus.Funded && matchesRefundDeposit(task, rec) &&
    typeof proofSubmissionId === "string" && proofSubmissionId === task.proofSubmissionId
    ? await lockPaymentClaim(task.id, decidedFrom(task), task) : null;
  if (!id || !rec || !locked || !isWallet(locked.claimant)) {
    const redis = getRedis();
    if (redis) await listForPerson(redis, `release:${taskId}`, "the favour changed while its payment waited");
    await unparkPayout(ref);
    return false;
  }
  // If this throws, the payment stays listed and the next run reads the chain first.
  const hash = await serverReleaseFavour(id, locked.claimant, addressFor(locked), { ref, units: rec.amount });
  await unparkPayout(ref);
  return !!await bookRelease(locked, hash, id, rec.amount, rec.feeBps, true);
}

/** Cron sweep for a pinned version-4 task: refunds to the funder after the deadline.
 *  bookOnly finds a refund that is already on chain and never sends one. */
export async function refundExpiredV4(task: Task, { bookOnly = false } = {}): Promise<{ txHash: string } | null> {
  const id = idFor(task);
  if (!id || task.escrowV2Version !== FAVOUR_POTS_VERSION || !isWallet(task.escrowV2Address)) return null;
  const address = task.escrowV2Address;
  const attempt = await readRefundAttempt(address, id);
  if (attempt.hash && await verifyPotsReceipt(attempt.hash, EVENT_FAVOUR_REFUNDED, id, address)) {
    return { txHash: attempt.hash };
  }
  const rec = await getFavourRecord(id, address);
  if (rec?.status === FavourStatus.Refunded) {
    for (const hash of await refundSubmissionHashes(address, id)) {
      if (hash !== attempt.hash && await verifyPotsReceipt(hash, EVENT_FAVOUR_REFUNDED, id, address)) return { txHash: hash };
    }
    const txHash = await findPotsEventTx(EVENT_FAVOUR_REFUNDED, id, address);
    return txHash && await verifyPotsReceipt(txHash, EVENT_FAVOUR_REFUNDED, id, address) ? { txHash } : null;
  }
  if (bookOnly || !rec || rec.status !== FavourStatus.Funded) return null;
  if (!await favourRefundRetryReady(attempt)) return null;
  if (BigInt(Math.floor(Date.now() / 1000)) <= rec.deadline) return null;
  let reservation: string | null = null;
  const txHash = await serverRefundFavour(id, address, async (hash) => {
    return reservation !== null && await saveRefundHash(address, id, reservation, hash);
  }, async () => {
    reservation = await reserveRefundAttempt(address, id, attempt);
    return reservation !== null;
  });
  return txHash && await verifyPotsReceipt(txHash, EVENT_FAVOUR_REFUNDED, id, address) ? { txHash } : null;
}
