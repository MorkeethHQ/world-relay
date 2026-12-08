import { getRedis } from "./redis";

// A passed proof whose points could not be written (FAVOUR11 cold review,
// finding 9). The points writers take a per-wallet lock that fails closed
// ("points system busy"). The favour is already complete and its completion
// slot is taken, so a retry by the helper is refused. Instead of losing the
// points silently, the pass is listed here for an operator to credit.
export const POINTS_OWED_KEY = "points:owed";

export type PointsOwed = { wallet: string; taskId: string; reason: string; at: string };

export async function recordPointsOwed(entry: Omit<PointsOwed, "at">): Promise<boolean> {
  const row: PointsOwed = { ...entry, reason: entry.reason.slice(0, 200), at: new Date().toISOString() };
  console.error(`[points-owed] ${row.wallet} on ${row.taskId}: ${row.reason}`);
  const redis = getRedis();
  if (!redis) return false;
  try {
    await redis.lpush(POINTS_OWED_KEY, JSON.stringify(row));
    return true;
  } catch (err) {
    console.error("[points-owed] could not record:", err);
    return false;
  }
}
