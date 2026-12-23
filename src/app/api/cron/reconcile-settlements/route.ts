import { NextRequest, NextResponse } from "next/server";
import { listTasks, markSettled } from "@/lib/store";
import { releaseEscrow, resolveDon } from "@/lib/escrow";
import { NEEDS_PERSON_SET } from "@/lib/needs-person";
import { openedPayment, serverPayoutsOpen, waitingPayouts } from "@/lib/server-payouts";
import { getRedis } from "@/lib/redis";
import { broadcastEvent } from "@/lib/sse";
import { notifyPaymentReleased } from "@/lib/notifications";
import { addNotification } from "@/lib/notifications-store";
import { postSettlementConfirmation } from "@/lib/xmtp";
import { reconcileBoundRelease } from "@/app/api/escrow-v2/reconcile-release";
import { isV4Task, payWaitingRelease, reconcileV4Release } from "@/app/api/escrow-v2/v4";
import { claimTag, hasEscrowBinding, hasPaymentApproval } from "@/lib/claim-epoch";
import { recoverReleasedFunding, resolveFundingTarget } from "@/lib/escrow-funding-target";
import { retryPendingUnlocks } from "@/lib/campaign-unlock";

// Reconciles funded "pass" tasks whose payout never confirmed on-chain.
//
// verify-proof marks a task pendingRelease=true when a verified, funded task
// fails to settle (releaseEscrow returned null — e.g. the USDC forward reverted
// or an RPC hiccup). This endpoint finds those tasks and re-runs releaseEscrow,
// which is idempotent: it never double-releases (guarded by the settle:{id}
// state in redis) and only returns a hash once the payout forward is confirmed.
//
// Auth: same CRON_SECRET bearer as the other crons. Admins can trigger it
// manually with the same secret for on-demand reconciliation.
export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const tasks = await listTasks();
  const pending = tasks.filter(
    (t) =>
      t.pendingRelease === true &&
      t.onChainId !== null &&
      typeof t.claimant === "string" &&
      t.claimant.startsWith("0x") &&
      t.claimant.length === 42
  );

  const settled: string[] = [];
  const stillPending: string[] = [];

  for (const task of pending) {
    const forwardTx = await releaseEscrow(task.onChainId!, task.claimant).catch((err) => {
      console.error(`[Reconcile] releaseEscrow failed for task ${task.id}:`, err);
      return null;
    });

    if (!forwardTx) {
      stillPending.push(task.id);
      continue;
    }

    // Only announce a payout once we've durably cleared pendingRelease. If this
    // write fails, leave the task pending so a later run retries (releaseEscrow
    // returns the same confirmed tx, no re-pay) and the user is notified once —
    // not every hour.
    const persisted = await markSettled(task.id, forwardTx).then(Boolean).catch((e) => {
      console.error(`[Reconcile] markSettled failed for ${task.id}:`, e);
      return false;
    });
    if (!persisted) {
      stillPending.push(task.id);
      continue;
    }
    settled.push(task.id);

    postSettlementConfirmation(task.id, claimTag(task), task.bountyUsdc, forwardTx).catch(console.error);
    if (task.claimant) {
      notifyPaymentReleased(task.claimant, task.bountyUsdc).catch(console.error);
      addNotification({
        userId: task.claimant,
        type: "payment_released",
        title: "Payment released!",
        body: `$${task.bountyUsdc} USDC sent to your wallet.`,
        taskId: task.id,
      }).catch(console.error);
    }
    await broadcastEvent("task:settled", {
      taskId: task.id,
      description: task.description.slice(0, 60),
      bountyUsdc: task.bountyUsdc,
      status: "completed",
    });
  }

  // Bets and operator releases the pause held. Old escrows are in the loop above.
  const payoutsOpen = await serverPayoutsOpen(), one = await openedPayment();
  for (const [ref, held] of Object.entries(await waitingPayouts().catch(() => ({} as Awaited<ReturnType<typeof waitingPayouts>>)))) {
    if (!payoutsOpen && ref !== one) continue;
    const [kind, id] = [ref.slice(0, ref.indexOf(":")), ref.slice(ref.indexOf(":") + 1)];
    try {
      if (kind === "pots") {
        (await payWaitingRelease(id, held.proofSubmissionId) ? settled : stillPending).push(id);
      } else if (kind === "don" && typeof held.verified === "boolean") {
        const hash = await resolveDon(Number(id), held.verified);
        const task = tasks.find((t) => t.donOnChainId === Number(id));
        (hash ? settled : stillPending).push(task?.id ?? ref);
        if (hash && held.verified && task?.claimant) {
          addNotification({ userId: task.claimant, type: "payment_released", title: "Payment released!", body: "Your winnings were sent to your wallet.", taskId: task.id }).catch(console.error);
        }
      }
    } catch (error) {
      console.error("[Reconcile] waiting payout failed:", ref, error);
      stillPending.push(id);
    }
  }

  // These rails reconcile already-confirmed chain state. This never initiates a payout.
  const newer = tasks.filter((task) => task.rewardType === "usdc-v2" &&
    !task.settlementTx && !task.escrowV2RefundTx);
  if (newer.length) {
    // Rotate the scan so older escrows are not starved by newer pending rows.
    const count = Math.min(newer.length, 6);
    const start = (Math.floor(Date.now() / 3_600_000) * count) % newer.length;
    for (let i = 0; i < count; i++) {
      const row = newer[(start + i) % newer.length];
      try {
        const task = hasEscrowBinding(row) ? row : await resolveFundingTarget(row, "verify-funded");
        if (!hasEscrowBinding(task)) {
          if (row.escrowTxHash) stillPending.push(row.id);
          continue;
        }
        const approved = hasPaymentApproval(row);
        const bindingMissing = !hasEscrowBinding(row) || !row.escrowTxHash;
        const funded = approved && bindingMissing ? await recoverReleasedFunding(row, task) : task;
        if (!funded) {
          stillPending.push(row.id);
          continue;
        }
        const response = await (isV4Task(funded) ? reconcileV4Release(funded) : reconcileBoundRelease(funded));
        (response.ok ? settled : stillPending).push(task.id);
      } catch (error) {
        console.error("[Reconcile] escrow receipt check failed:", row.id, error);
        stillPending.push(row.id);
      }
    }
  }

  // Campaign unlocks whose payout broadcast was lost, reverted, or never sent.
  // tryUnlockPayout is idempotent (state + lock in redis), same discipline as
  // releaseEscrow above.
  const unlocks = await retryPendingUnlocks().catch((err) => {
    console.error("[Reconcile] retryPendingUnlocks failed:", err);
    return { retried: 0, settled: 0 };
  });

  // Payouts nobody may retry until a person has looked at the chain.
  const needsPerson = await getRedis()?.smembers(NEEDS_PERSON_SET).catch(() => null) ?? null;

  return NextResponse.json({
    payoutsOpen,
    waiting: await waitingPayouts().then(Object.keys).catch(() => null),
    needsPerson,
    checked: pending.length,
    settled: settled.length,
    settledTaskIds: settled,
    stillPending: stillPending.length,
    stillPendingTaskIds: stillPending,
    unlockRetries: unlocks.retried,
    unlocksSettled: unlocks.settled,
    checkedAt: new Date().toISOString(),
  });
}
