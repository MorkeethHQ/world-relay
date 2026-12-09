import type { Task } from "./types";
import { simplePaymentStep } from "./simple-payment";

// FAVOUR18 (9 Dec 2026): the funder's own list. One row per favour they posted,
// with the single next thing to do. No proof, wallet or chain detail.
export type MyFavourNext = "fund" | "pay" | "reclaim" | "paid" | "refunded" | "funded" | "waiting" | "in_progress" | "done" | "closed";
export type MyFavour = { id: string; description: string; rewardType: Task["rewardType"]; bountyUsdc: number; next: MyFavourNext; createdAt: string };

export function nextForPoster(task: Task, poster: string): MyFavourNext {
  const step = simplePaymentStep(task, poster);
  if (step === null) {
    if (task.status === "open") return "waiting";
    if (task.status === "claimed") return "in_progress";
    return task.status === "completed" ? "done" : "closed";
  }
  switch (step) {
    case "fund": return "fund";
    case "pay": return "pay";
    case "held": return "reclaim";
    case "done": return "paid";
    case "refunded": return "refunded";
    case "closed": return "closed";
    default: return task.escrowTxHash ? "funded" : task.claimant ? "in_progress" : "waiting";
  }
}

// A favour that needs the funder (fund, pay, reclaim) is never cut by the limit:
// for held money this list is the way back to the refund (cold review, 9 Dec).
const NEEDS_YOU: MyFavourNext[] = ["fund", "pay", "reclaim"];

export function myPostedFavours(tasks: Task[], me: string, limit = 30): MyFavour[] {
  const who = me.toLowerCase();
  const rows = tasks
    .filter((t) => t.poster?.toLowerCase() === who)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((t) => ({ id: t.id, description: t.description, rewardType: t.rewardType, bountyUsdc: t.bountyUsdc, next: nextForPoster(t, me), createdAt: t.createdAt }));
  const urgent = rows.filter((r) => NEEDS_YOU.includes(r.next));
  const rest = rows.filter((r) => !NEEDS_YOU.includes(r.next)).slice(0, Math.max(0, limit - urgent.length));
  const keep = new Set([...urgent, ...rest]);
  return rows.filter((r) => keep.has(r));
}
