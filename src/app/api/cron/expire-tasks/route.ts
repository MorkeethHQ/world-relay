import { parkedPayout } from "@/lib/server-payouts";
import { endWaitAfterReturn, tellPosterReturned } from "@/lib/money-returned";
import { NextRequest, NextResponse } from "next/server";
import { expireOpenTask, listTasks, markEscrowV2Refunded } from "@/lib/store";
import { getRedis } from "@/lib/redis";
import { broadcastEvent } from "@/lib/sse";
import { notifyClaimReminder } from "@/lib/notifications";
import { refundEscrow } from "@/lib/escrow";
import { refundExpiredEscrowV2, ESCROW_V2_CONFIRM_GRACE_S, getEscrowV2Record, usdToUnits } from "@/lib/escrow-v2";
import { favourIdFor, getFavourRecord, FAVOUR_POTS_VERSION } from "@/lib/favour-pots";
import { refundExpiredV4 } from "@/app/api/escrow-v2/v4";
import { addNotification } from "@/lib/notifications-store";
import { postToThread } from "@/lib/xmtp";
import { resolveFundingTarget } from "@/lib/escrow-funding-target";
import { USDC_ADDRESS } from "@/lib/contracts";
import type { Task } from "@/lib/types";
import { SHARED, hasEscrowBinding } from "@/lib/claim-epoch";

const SEVEN_DAYS = 7 * 24 * 3600_000;
const FOURTEEN_DAYS = 14 * 24 * 3600_000;

async function refundTarget(task: Task): Promise<Task | null> {
  if (task.escrowTxHash && hasEscrowBinding(task)) return task;

  const target = await resolveFundingTarget(task, "verify-funded");
  if (!hasEscrowBinding(target) || !/^0x[0-9a-f]{40}$/i.test(task.poster)) return null;

  const address = target.escrowV2Address as `0x${string}`;
  if (target.escrowV2Version === FAVOUR_POTS_VERSION) {
    const record = await getFavourRecord(favourIdFor(task.poster as `0x${string}`, task.id), address);
    if (!record || record.token.toLowerCase() !== USDC_ADDRESS.toLowerCase() ||
        record.funder.toLowerCase() !== task.poster.toLowerCase() || record.amount !== usdToUnits(task.bountyUsdc)) return null;
  } else {
    const record = await getEscrowV2Record(task.id, address);
    if (!record || record.funder.toLowerCase() !== task.poster.toLowerCase() ||
        record.amount !== usdToUnits(task.bountyUsdc)) return null;
  }
  return target;
}

export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let tasks: Awaited<ReturnType<typeof listTasks>>;
  try {
    tasks = await listTasks({ strict: true });
  } catch {
    return NextResponse.json({ error: "The expiry sweep could not read the task index." }, { status: 503 });
  }
  const now = Date.now();
  const expired: string[] = [];
  const reminded: string[] = [];
  const archived: string[] = [];
  const staleNotified: string[] = [];

  const redis = getRedis();

  const sweptV2: string[] = [];

  for (const task of tasks) {
    // Escrow-v2 abandoned-escrow safety net. The poster's own refund button is
    // the primary exit (surfaced in the task panel the moment the escrow
    // deadline passes); this sweep only fires 14 days AFTER that, so a poster
    // who wants to pay late-but-good work keeps release available for two full
    // weeks past the confirm-grace window. refund() is anyone-callable on the
    // contract and ALWAYS pays the bound funder, so the relayer key gains no
    // power here. The intake switch does not disable a bound refund.
    const refundableFrom = new Date(task.deadline).getTime() + ESCROW_V2_CONFIRM_GRACE_S * 1000;
    // An approved payment that only our own pause holds is not abandoned, so
    // nothing is sent back for it. The poster can still take the money back with
    // their own refund button, so a refund that is already on chain is saved, and
    // without the wait. A list that cannot be read stops the sending only.
    const held = task.rewardType === "usdc-v2" && !task.settlementTx && !task.escrowV2RefundTx && now > refundableFrom
      ? await parkedPayout(`pots:${task.id}`).then(Boolean, () => null) : false;
    if (
      task.rewardType === "usdc-v2" &&
      !task.settlementTx &&
      !task.escrowV2RefundTx &&
      now > refundableFrom + (held ? 0 : FOURTEEN_DAYS)
    ) {
      const bookOnly = held !== false;
      // Version 4 (FavourPots) tasks refund on their own contract; V2_1 tasks keep the V2_1 call.
      const target = await refundTarget(task).catch((err) => {
        console.error(`[Cron] escrow binding could not be recovered for task ${task.id}:`, err);
        return null;
      });
      const swept = target && await (target.escrowV2Version === FAVOUR_POTS_VERSION
        ? refundExpiredV4(target, { bookOnly })
        : refundExpiredEscrowV2(target.id, target.escrowV2Address as `0x${string}`, { bookOnly })
      ).catch((err) => {
        console.error(`[Cron] escrow-v2 refund sweep failed for task ${task.id}:`, err);
        return null;
      });
      if (target && swept && await markEscrowV2Refunded(target, swept.txHash)) {
        sweptV2.push(task.id);
        await tellPosterReturned(task);
        await endWaitAfterReturn(task);
        continue;
      }
    }

    // Claim reminders for claimed tasks without proof
    if (task.status === "claimed" && task.claimant) {
      const claimedAge = now - new Date(task.createdAt).getTime();
      const deadline = new Date(task.deadline).getTime();
      const twoHours = 2 * 3600_000;
      if (claimedAge > twoHours && deadline > now && !task.proofImageUrl) {
        const reminderKey = `reminder:${task.id}`;
        if (redis) {
          const alreadySent = await redis.get(reminderKey);
          if (!alreadySent) {
            await redis.set(reminderKey, "1", { ex: 86400 });
            notifyClaimReminder(task.claimant, task.description, task.bountyUsdc, task.rewardType).catch(console.error);
            reminded.push(task.id);
          }
        }
      }
    }

    if (task.status !== "open" && task.status !== "claimed") continue;

    const taskAge = now - new Date(task.createdAt).getTime();
    const deadline = new Date(task.deadline).getTime();

    // 14-day auto-archive: open tasks with no claims, older than 14 days
    if (task.status === "open" && !task.claimant && taskAge > FOURTEEN_DAYS) {
      if (!await expireOpenTask(task, true)) continue;
      archived.push(task.id);

      // Refund escrow if funded on-chain
      if (task.onChainId !== null) {
        const refundTx = await refundEscrow(task.onChainId).catch((err) => {
          console.error(`[Cron] Refund failed for task ${task.id}:`, err);
          return null;
        });
        if (refundTx) {
          postToThread(task.id, SHARED, `Task archived after 14 days with no claims. $${task.bountyUsdc} USDC refunded to creator.`).catch(console.error);
        }
      }

      // Notify creator
      addNotification({
        userId: task.poster,
        type: "task_archived",
        title: "Task archived",
        body: `"${task.description.slice(0, 40)}..." had no claims after 14 days.`,
        taskId: task.id,
      }).catch(console.error);

      await broadcastEvent("task:expired", {
        taskId: task.id,
        description: task.description.slice(0, 60),
      });

      continue;
    }

    // 7-day stale notification: open tasks with no claims, older than 7 days
    if (task.status === "open" && !task.claimant && taskAge > SEVEN_DAYS && taskAge <= FOURTEEN_DAYS) {
      const staleKey = `stale:${task.id}`;
      if (redis) {
        const alreadyNotified = await redis.get(staleKey);
        if (!alreadyNotified) {
          await redis.set(staleKey, "1", { ex: 7 * 86400 });
          addNotification({
            userId: task.poster,
            type: "task_stale",
            title: "Task going stale",
            body: `"${task.description.slice(0, 40)}..." has no claims after 7 days. It will be archived in ${Math.ceil((FOURTEEN_DAYS - taskAge) / 86400_000)} days.`,
            taskId: task.id,
          }).catch(console.error);
          staleNotified.push(task.id);
        }
      }
    }

    // Standard deadline expiry
    if (deadline > now) continue;

    if (!await expireOpenTask(task, false)) continue;
    expired.push(task.id);

    if (task.onChainId !== null) {
      const refundTx = await refundEscrow(task.onChainId).catch((err) => {
        console.error(`[Cron] Refund on expiry failed for task ${task.id}:`, err);
        return null;
      });
      if (refundTx) {
        addNotification({
          userId: task.poster,
          type: "task_expired",
          title: "Task expired",
          body: `"${task.description.slice(0, 40)}..." expired. $${task.bountyUsdc} USDC refunded.`,
          taskId: task.id,
        }).catch(console.error);
      }
    }

    await broadcastEvent("task:expired", {
      taskId: task.id,
      description: task.description.slice(0, 60),
    });
  }

  return NextResponse.json({
    expired: expired.length,
    expiredTaskIds: expired,
    archived: archived.length,
    archivedTaskIds: archived,
    staleNotified: staleNotified.length,
    reminded: reminded.length,
    escrowV2Swept: sweptV2,
    checkedAt: new Date().toISOString(),
  });
}
