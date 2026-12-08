import { decidedFrom, hasAcceptedProof, hasEscrowBinding, hasPaymentApproval } from "@/lib/claim-epoch";
import { NextRequest, NextResponse } from "next/server";
import {
  ESCROW_V2_VERSION,
  ESCROW_V2_FUND_DISCLOSURE,
  ESCROW_V2_EVENT_FUNDED,
  ESCROW_V2_EVENT_RELEASED,
  ESCROW_V2_EVENT_REFUNDED,
  EscrowV2Status,
  escrowV2Address,
  escrowV2Enabled,
  escrowV2MaxUsd,
  escrowV2MaxConcurrent,
  escrowV2TaskId,
  escrowV2DeadlineFor,
  usdToUnits,
  getEscrowV2Record,
  verifyEscrowV2Funded,
  verifyEscrowV2Receipt,
  findEscrowV2EventTx,
  buildFundTransactions,
  buildReleaseTransaction,
  buildRefundTransaction,
  refundExpiredEscrowV2,
} from "@/lib/escrow-v2";
import {
  getTask,
  lockPaymentClaim,
  markEscrowV2Funded,
  markEscrowV2Settled,
  markEscrowV2Refunded,
  recordUnmatchedEscrowPayout,
} from "@/lib/store";
import { getAuthedAddress, ownerRefusal } from "@/lib/session";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { recordCompletion, getReputation } from "@/lib/reputation";
import { recordFavourCompleted, completionPointsFor } from "@/lib/proof-of-favour";
import { notifyPaymentReleased } from "@/lib/notifications";
import { addNotification } from "@/lib/notifications-store";
import { trackEvent } from "@/lib/track";
import type { Task } from "@/lib/types";
import { isHiddenTask } from "@/lib/task-visibility";
import { reserveEscrowFundingTargets } from "@/lib/escrow-funding-intent";
import { resolveFundingTarget } from "@/lib/escrow-funding-target";
import { handleV4, isV4Task, v4State } from "./v4";
import {
  FAVOUR_POTS_DISCLOSURE,
  FAVOUR_POTS_VERSION,
  currentFeeBps,
  favourPotsAddress,
  newFundingRailVersion,
} from "@/lib/favour-pots";

/**
 * FavourEscrowV2 intake surface — the demand-gated USDC flow.
 *
 * ESCROW_V2_ENABLED gates intake. Existing, exactly bound exits stay available.
 * Custody stays retired (src/lib/custody.ts) — this rail never takes custody:
 * the poster funds the verified escrow contract from their OWN wallet, and
 * the contract binds recipient + amount at fund time.
 *
 * Trust model, every action:
 *   - prepare-* only BUILDS transactions; the poster signs in World App.
 *   - verify-* changes app state ONLY after (a) the on-chain escrow record
 *     matches what the app expects AND (b) the reported tx hash carries the
 *     matching event from the escrow contract for this task id. The client's
 *     word is never sufficient (the "mark paid without chain state" failure
 *     class, SECURITY-INVARIANTS.md method).
 *   - Funded tasks resolve against their PINNED contract address
 *     (task.escrowV2Address), so a future config flip strands nothing.
 */

function dark() {
  return NextResponse.json({ error: "not found" }, { status: 404 });
}

function fundingCheckUnavailable() {
  return NextResponse.json({ error: "Escrow binding could not be confirmed. Try again later." }, { status: 503 });
}

function bindingNeedsReview() {
  return NextResponse.json({ error: "Escrow binding requires reconciliation before this operation." }, { status: 409 });
}

function pinnedAddress(task: Task): `0x${string}` {
  return (task.escrowV2Address ?? escrowV2Address()) as `0x${string}`;
}

// R2 finding 2, 14 Oct 2026: GET ?taskId= and prepare-refund named the funder
// and the recipient to anyone. The wallets now go to a signed-in party only:
// the task's poster or claimant, or the record's funder or recipient. Everyone
// else reads the same state without them.
function isParty(req: NextRequest, ...wallets: Array<string | null | undefined>): boolean {
  const me = getAuthedAddress(req, Date.now())?.toLowerCase();
  return !!me && wallets.some((w) => typeof w === "string" && w.toLowerCase() === me);
}

function isSettledV2(status: number | undefined): boolean {
  return status === EscrowV2Status.Released || status === EscrowV2Status.Refunded;
}

export async function GET(req: NextRequest) {
  const appTaskId = req.nextUrl.searchParams.get("taskId");
  if (!appTaskId) {
    if (!escrowV2Enabled()) return dark();
    // Feature-detection surface for the client: rail is open, here are the
    // launch parameters. When the rail is dark this whole route 404s, so the
    // client treats "404" as "USDC favours unavailable".
    const maxUsd = escrowV2MaxUsd();
    const maxConcurrent = escrowV2MaxConcurrent();
    if (newFundingRailVersion() === FAVOUR_POTS_VERSION) {
      // New fundings go to FavourPots; old V2_1 escrows still resolve by their pinned address.
      return NextResponse.json({
        enabled: true,
        contract: favourPotsAddress(),
        version: FAVOUR_POTS_VERSION,
        rail: FAVOUR_POTS_VERSION,
        feeBps: await currentFeeBps(),
        minUsd: 0.1,
        maxUsd: Number.isFinite(maxUsd) ? maxUsd : null,
        maxConcurrent: Number.isFinite(maxConcurrent) ? maxConcurrent : null,
        disclosure: FAVOUR_POTS_DISCLOSURE,
      });
    }
    return NextResponse.json({
      enabled: true,
      contract: escrowV2Address(),
      version: ESCROW_V2_VERSION,
      maxUsd: Number.isFinite(maxUsd) ? maxUsd : null,
      maxConcurrent: Number.isFinite(maxConcurrent) ? maxConcurrent : null,
      disclosure: ESCROW_V2_FUND_DISCLOSURE,
    });
  }
  let task = await getTask(appTaskId);
  if (task && isHiddenTask(task) && !isParty(req, task.poster, task.claimant, task.welcomeFor)) return dark();
  const incompleteBinding = task?.rewardType === "usdc-v2" && !!task.escrowTxHash && !hasEscrowBinding(task);

  if (!escrowV2Enabled() && (!task || task.rewardType !== "usdc-v2")) return dark();
  if (task) {
    try { task = await resolveFundingTarget(task, "read"); }
    catch { return fundingCheckUnavailable(); }
  }
  if (!escrowV2Enabled() && (!task || !hasEscrowBinding(task))) return dark();
  if (incompleteBinding && (!task || !hasEscrowBinding(task))) return bindingNeedsReview();
  if (task && isV4Task(task)) return v4State(req, task, incompleteBinding);
  const address = task ? pinnedAddress(task) : escrowV2Address();
  const record = await getEscrowV2Record(appTaskId, address);
  if (incompleteBinding && task && (!record || record.status === EscrowV2Status.None ||
      record.funder.toLowerCase() !== task.poster.toLowerCase() || record.amount !== usdToUnits(task.bountyUsdc))) return bindingNeedsReview();
  const nowS = BigInt(Math.floor(Date.now() / 1000));
  const isTaskParty = isParty(req, task?.poster, task?.claimant);
  const isRecordParty = !!record && isParty(req, task?.poster, task?.claimant, record.funder, record.recipient);
  // Once a favour is paid or refunded, a guest or unrelated session sees the
  // status only. The exact amount and the contract slot stay with the parties.
  // Fail closed: a failed chain read (record null) or a booked receipt counts as settled.
  const showSettlement = isTaskParty || isRecordParty ||
    (!!record && !isSettledV2(record.status) && !task?.settlementTx && !task?.escrowV2RefundTx);
  return NextResponse.json({
    ...(isTaskParty && task?.settlementTx && record?.status === EscrowV2Status.Released && task.escrowV2PaidUsdc != null ? { paidUsdc: task.escrowV2PaidUsdc } : {}),
    ...(showSettlement ? { address, taskId: escrowV2TaskId(appTaskId) } : {}),
    disclosure: ESCROW_V2_FUND_DISCLOSURE,
    record: record && {
      ...(isRecordParty
        ? { funder: record.funder, recipient: record.recipient }
        : {}),
      ...(showSettlement ? { amount: record.amount.toString() } : {}),
      deadline: record.deadline.toString(),
      status: record.status,
      refundable: record.status === EscrowV2Status.Funded && nowS > record.deadline,
    },
  }, { headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
}

export async function POST(req: NextRequest) {

  const ip = getClientIp(req);
  const { ok } = await rateLimit(`escrow-v2:${ip}`, 20, 60_000);
  if (!ok) {
    return NextResponse.json({ error: "Too many requests. Try again in a minute." }, { status: 429 });
  }

  let body: {
    action?: string;
    taskId?: string;
    poster?: string;
    txHash?: string;
    secret?: string;
    recipient?: string;
    proofSubmissionId?: string | null;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  const { action, taskId, poster } = body;
  let { txHash } = body;
  if (!action || !taskId) {
    return NextResponse.json({ error: "action and taskId required" }, { status: 400 });
  }

  if (!escrowV2Enabled() && action === "prepare-fund") return dark();
  let task = await getTask(taskId);
  if (task && isHiddenTask(task) && !isParty(req, task.poster, task.claimant, task.welcomeFor)) {
    const cron = action === "refund-expired" && process.env.CRON_SECRET &&
      req.headers.get("authorization") === `Bearer ${process.env.CRON_SECRET}`;
    const review = action === "review-release" && process.env.ADMIN_SECRET && body.secret === process.env.ADMIN_SECRET;
    if (!cron && !review) return dark();
  }
  const refundRecovery = action === "prepare-refund" || action === "verify-refunded";
  const incompleteBinding = task?.rewardType === "usdc-v2" && !!task.escrowTxHash && !hasEscrowBinding(task);
  if (incompleteBinding && !refundRecovery && action !== "verify-funded") return bindingNeedsReview();
  if (task && (action === "prepare-fund" || action === "verify-funded" || refundRecovery)) {
    try { task = await resolveFundingTarget(task, action === "prepare-fund" ? action : "verify-funded"); }
    catch { return fundingCheckUnavailable(); }
  }
  if (incompleteBinding && (!task || !hasEscrowBinding(task))) return bindingNeedsReview();
  if (incompleteBinding && task) {
    if (action === "verify-funded" && !txHash) txHash = task.escrowTxHash ?? undefined;
    task = { ...task, escrowTxHash: null };
    body.txHash = txHash;
  }
  if (!escrowV2Enabled() && (!task || !hasEscrowBinding(task))) return dark();
  if (task?.rewardType === "usdc-v2" && action !== "prepare-fund" &&
      action !== "verify-funded" && (!hasEscrowBinding(task) || (!task.escrowTxHash && !refundRecovery))) {
    return bindingNeedsReview();
  }
  if (task && isV4Task(task)) return handleV4(req, action, task, body);

  switch (action) {
    // -----------------------------------------------------------------------
    // POSTER: build approve+fund for MiniKit after a claimant accepted.
    // -----------------------------------------------------------------------
    case "prepare-fund": {
      if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });
      if (task.rewardType !== "usdc-v2") {
        return NextResponse.json({ error: "Not an escrow-v2 task" }, { status: 400 });
      }
      if (!poster || poster !== task.poster) {
        return NextResponse.json({ error: "Only the poster can fund" }, { status: 403 });
      }
      const authErr = ownerRefusal(req, poster, Date.now());
      if (authErr) return NextResponse.json(authErr, { status: 403 });
      if (task.status !== "claimed" || !task.claimant) {
        // Demand-gated custody: money moves ONLY once a matched counterparty
        // exists. No claimant, no fund step — ever.
        return NextResponse.json({ error: "Fund after someone accepts the favour" }, { status: 400 });
      }
      if (!/^0x[0-9a-fA-F]{40}$/.test(task.claimant)) {
        return NextResponse.json({ error: "Claimant has no wallet address" }, { status: 400 });
      }
      if (task.escrowTxHash) {
        return NextResponse.json({ error: "Already funded" }, { status: 409 });
      }
      // Concurrency cap (env-configurable; unlimited when unset).
      // Double-fund fail-closed: the contract reverts TaskAlreadyFunded, but
      // refuse to even build the transaction if the slot is taken on-chain.
      const existing = await getEscrowV2Record(taskId, pinnedAddress(task));
      if (!existing) return fundingCheckUnavailable();
      if (existing.status !== EscrowV2Status.None) {
        return NextResponse.json({ error: "Escrow slot already used on-chain" }, { status: 409 });
      }
      const amount = usdToUnits(task.bountyUsdc);
      const deadline = escrowV2DeadlineFor(task.deadline);
      const address = pinnedAddress(task);
      try {
        const reserved = await reserveEscrowFundingTargets(task.poster, [task.id], { address, version: ESCROW_V2_VERSION }, escrowV2MaxConcurrent());
        if (reserved === "cap") return NextResponse.json({ error: "Settle an outstanding favour before funding another." }, { status: 429 });
        if (reserved === "conflict") {
          return NextResponse.json({ error: "Funding was already prepared for another contract. Reload before continuing." }, { status: 409 });
        }
      } catch { return fundingCheckUnavailable(); }
      const payload = buildFundTransactions(
        taskId,
        task.claimant as `0x${string}`,
        amount,
        deadline,
        address
      );
      trackEvent("escrow_v2_prepare_fund", { taskId, bounty: task.bountyUsdc }).catch(() => {});
      return NextResponse.json({
        payload,
        contract: address,
        taskIdHash: escrowV2TaskId(taskId),
        recipient: task.claimant,
        amount: amount.toString(),
        deadline: deadline.toString(),
        disclosure: ESCROW_V2_FUND_DISCLOSURE,
      });
    }

    // -----------------------------------------------------------------------
    // ANYONE: report a fund tx. State changes only on verified chain truth.
    // -----------------------------------------------------------------------
    case "verify-funded": {
      if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });
      if (task.rewardType !== "usdc-v2") {
        return NextResponse.json({ error: "Not a fundable escrow-v2 task" }, { status: 400 });
      }
      if (task.escrowTxHash && task.escrowV2Address) {
        return NextResponse.json({ funded: true, already: true });
      }
      const address = pinnedAddress(task);
      // Booking a deposit preserves the funder's refund path even if the
      // bound recipient no longer holds the favour.
      const record = await verifyEscrowV2Funded(
        taskId,
        {
          amount: usdToUnits(task.bountyUsdc),
          funder: task.poster as `0x${string}`,
        },
        address
      );
      if (!record) {
        return NextResponse.json({ funded: false, error: "On-chain state does not match" }, { status: 409 });
      }
      // (b) The stored hash comes from the CHAIN's own logs first (zero client
      //     trust); a client-supplied hash is only a fallback and still has to
      //     carry this escrow's Funded event for this task id. World App often
      //     returns a userOpHash, which is why the log query is primary.
      let confirmedTx = await findEscrowV2EventTx(taskId, ESCROW_V2_EVENT_FUNDED, address);
      if (!confirmedTx && txHash && (await verifyEscrowV2Receipt(txHash, ESCROW_V2_EVENT_FUNDED, taskId, address))) {
        confirmedTx = txHash;
      }
      if (!confirmedTx) {
        return NextResponse.json({ funded: false, error: "Could not corroborate the funding transaction yet — try again shortly" }, { status: 409 });
      }
      // If the wallet the escrow pays no longer holds the favour, the store
      // ends that claim as it books the escrow.
      const updated = await markEscrowV2Funded(taskId, {
        contractAddress: address,
        version: task.escrowV2Version ?? ESCROW_V2_VERSION,
        fundTxHash: confirmedTx,
        boundRecipient: record.recipient,
      });
      trackEvent("escrow_v2_funded", { taskId, bounty: task.bountyUsdc }).catch(() => {});
      if (updated?.claimant?.toLowerCase() === record.recipient.toLowerCase() && task.claimant?.toLowerCase() === record.recipient.toLowerCase()) addNotification({
        userId: record.recipient,
        type: "task_claimed",
        title: "Escrow funded!",
        body: `$${task.bountyUsdc} USDC is locked on-chain for "${task.description.slice(0, 40)}...". It releases when the poster confirms.`,
        taskId,
      }).catch(console.error);
      return NextResponse.json({ funded: !!updated });
    }

    // -----------------------------------------------------------------------
    // POSTER: confirm completion => build the release tx (funder-only on-chain).
    // -----------------------------------------------------------------------
    case "prepare-release": {
      if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });
      if (task.rewardType !== "usdc-v2" || !task.escrowV2Address) {
        return NextResponse.json({ error: "Not a funded escrow-v2 task" }, { status: 400 });
      }
      if (!poster || poster !== task.poster) {
        return NextResponse.json({ error: "Only the poster can release" }, { status: 403 });
      }
      const authErr = ownerRefusal(req, poster, Date.now());
      if (authErr) return NextResponse.json(authErr, { status: 403 });
      const record = await getEscrowV2Record(taskId, pinnedAddress(task));
      if (!record || record.status !== EscrowV2Status.Funded || record.amount !== usdToUnits(task.bountyUsdc) ||
          record.funder.toLowerCase() !== task.poster.toLowerCase()) {
        return NextResponse.json({ error: "Escrow is not in a releasable state" }, { status: 409 });
      }
      // The contract pays the wallet bound at fund time. Hand over a release
      // only when that wallet is the person holding the favour now, so nobody is
      // paid for another helper's work (FAVOUR11 cold review, finding 1).
      if (!task.claimant || record.recipient.toLowerCase() !== task.claimant.toLowerCase()) {
        return NextResponse.json({ error: "The escrow pays a different helper than the one on this favour. Payment needs review." }, { status: 409 });
      }
      const current = await getTask(taskId);
      if (!current || !hasAcceptedProof(current) || current.claimant?.toLowerCase() !== record.recipient.toLowerCase() ||
          current.escrowV2Address !== task.escrowV2Address || current.escrowV2RefundTx || current.settlementTx ||
          body.proofSubmissionId !== (current.proofSubmissionId ?? null)) {
        return NextResponse.json({ error: "Reload and review the accepted proof before releasing payment." }, { status: 409 });
      }
      const locked = await lockPaymentClaim(taskId, decidedFrom(current), task);
      if (!locked) return NextResponse.json({ error: "Reload and review the accepted proof before releasing payment." }, { status: 409 });
      return NextResponse.json({
        payload: buildReleaseTransaction(taskId, pinnedAddress(task)),
        recipient: record.recipient,
        amount: record.amount.toString(),
      });
    }

    // -----------------------------------------------------------------------
    // ANYONE: report a release tx. Books the payment only on chain truth.
    // -----------------------------------------------------------------------
    case "verify-released": {
      if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });
      if (task.rewardType !== "usdc-v2" || !task.escrowV2Address) {
        return NextResponse.json({ error: "Not a funded escrow-v2 task" }, { status: 400 });
      }
      if (task.settlementTx) {
        return NextResponse.json({ released: true, already: true });
      }
      const address = pinnedAddress(task);
      const record = await getEscrowV2Record(taskId, address);
      if (!record || record.status !== EscrowV2Status.Released) {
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

    // -----------------------------------------------------------------------
    // POSTER: reclaim an expired escrow (chain allows anyone post-deadline;
    // destination is always the funder).
    // -----------------------------------------------------------------------
    case "prepare-refund": {
      if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });
      if (task.rewardType !== "usdc-v2" || !task.escrowV2Address) {
        return NextResponse.json({ error: "Not a funded escrow-v2 task" }, { status: 400 });
      }
      const record = await getEscrowV2Record(taskId, pinnedAddress(task));
      const nowS = BigInt(Math.floor(Date.now() / 1000));
      if (!record || record.status !== EscrowV2Status.Funded || nowS <= record.deadline ||
          (!task.escrowTxHash && (record.funder.toLowerCase() !== task.poster.toLowerCase() || record.amount !== usdToUnits(task.bountyUsdc)))) {
        return NextResponse.json({ error: "Escrow is not refundable yet" }, { status: 409 });
      }
      return NextResponse.json({
        payload: buildRefundTransaction(taskId, pinnedAddress(task)),
        ...(isParty(req, task.poster, task.claimant, record.funder, record.recipient) ? { funder: record.funder } : {}),
        amount: record.amount.toString(),
      });
    }

    // -----------------------------------------------------------------------
    // ANYONE: report a refund tx. State changes only on chain truth.
    // -----------------------------------------------------------------------
    case "verify-refunded": {
      if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });
      if (task.rewardType !== "usdc-v2" || !task.escrowV2Address) {
        return NextResponse.json({ error: "Not a funded escrow-v2 task" }, { status: 400 });
      }
      if (task.escrowV2RefundTx) {
        return NextResponse.json({ refunded: true, already: true });
      }
      const address = pinnedAddress(task);
      const record = await getEscrowV2Record(taskId, address);
      if (!record || record.status !== EscrowV2Status.Refunded ||
          (!task.escrowTxHash && (record.funder.toLowerCase() !== task.poster.toLowerCase() || record.amount !== usdToUnits(task.bountyUsdc)))) {
        return NextResponse.json({ refunded: false, error: "Chain does not show Refunded" }, { status: 409 });
      }
      let confirmedTx = await findEscrowV2EventTx(taskId, ESCROW_V2_EVENT_REFUNDED, address);
      if (!confirmedTx && txHash && (await verifyEscrowV2Receipt(txHash, ESCROW_V2_EVENT_REFUNDED, taskId, address))) {
        confirmedTx = txHash;
      }
      if (!confirmedTx) {
        return NextResponse.json({ refunded: false, error: "Could not corroborate the refund transaction yet — try again shortly" }, { status: 409 });
      }
      const updated = await markEscrowV2Refunded(task, confirmedTx);
      if (!updated) return NextResponse.json({ refunded: false });
      trackEvent("escrow_v2_refunded", { taskId, bounty: task.bountyUsdc }).catch(() => {});
      addNotification({
        userId: task.poster,
        type: "flagged",
        title: "Escrow refunded",
        body: `$${task.bountyUsdc} USDC returned to your wallet for "${task.description.slice(0, 40)}...".`,
        taskId,
      }).catch(console.error);
      return NextResponse.json({ refunded: !!updated });
    }

    // -----------------------------------------------------------------------
    // CRON: sweep an expired escrow with the relayer key. Destination is
    // chain-enforced to the bound funder; the trigger sits behind CRON_SECRET
    // like other sweeps.
    // -----------------------------------------------------------------------
    case "refund-expired": {
      const auth = req.headers.get("authorization");
      if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
        return NextResponse.json({ error: "unauthorized" }, { status: 401 });
      }
      if (!task || task.rewardType !== "usdc-v2" || !task.escrowTxHash || !hasEscrowBinding(task)) return bindingNeedsReview();
      const result = await refundExpiredEscrowV2(taskId, pinnedAddress(task));
      if (!result) return NextResponse.json({ refunded: false, txHash: null });
      const saved = await markEscrowV2Refunded(task, result.txHash);
      return NextResponse.json({ refunded: saved, txHash: saved ? result.txHash : null });
    }

    default:
      return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }
}
