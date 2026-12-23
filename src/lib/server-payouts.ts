import { getRedis } from "./redis";
import type { Task } from "./types";

// ONE PAUSE for every payment the server signs to a helper or as a bond.
//
//   payouts:server   {"open":true}   only an operator writes it, no build does
//                    {"open":false,"only":"escrow:7"}  opens that one payment and no other
//   payouts:waiting  hash            payouts the pause held, one field each:
//     escrow:<onChainId>  the hourly job sends it through releaseEscrow
//     don:<id>            {verified}, the hourly job resolves the bet
//     pots:<taskId>       {proofSubmissionId}, the hourly job releases it
//
// Missing, unreadable or anything but open === true means closed. Refunds to a
// poster, a poster's own signature and the campaign payouts (which have their own
// switch, bound to a build) do not read this.
export const SERVER_PAYOUTS_KEY = "payouts:server";
export const WAITING_KEY = "payouts:waiting";

/** For a write that must read the switch in the same step as its reservation. */
export const PAYOUTS_OPEN_LUA = `
local function payoutsOpen(k, ref)
  local raw = redis.call('GET', k)
  if not raw then return false end
  local ok, v = pcall(cjson.decode, raw)
  if not ok or type(v) ~= 'table' then return false end
  return v.open == true or (ref ~= nil and v.only == ref)
end
`;

function parse<T>(raw: unknown): T | null {
  if (typeof raw !== "string") return (raw ?? null) as T | null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

/** ref is the name of the payment in the waiting list. Without it, only a full opening counts. */
export async function serverPayoutsOpen(ref?: string): Promise<boolean> {
  try {
    const redis = getRedis();
    if (!redis) return false;
    const now = parse<{ open?: unknown; only?: unknown }>(await redis.get(SERVER_PAYOUTS_KEY));
    return now?.open === true || (ref !== undefined && now?.only === ref);
  } catch (err) {
    console.error("[Payouts] the switch could not be read, so payouts stay closed:", err);
    return false;
  }
}

/** Keeps the first record for a payout. True only if it is saved. Never throws. */
export async function parkPayout(ref: string, data: Record<string, unknown> = {}): Promise<boolean> {
  try {
    const redis = getRedis();
    if (!redis) return false;
    await redis.hsetnx(WAITING_KEY, ref, JSON.stringify({ ...data, since: new Date().toISOString() }));
    return true;
  } catch (err) {
    console.error(`[Payouts] could not list waiting payout ${ref}:`, err);
    return false;
  }
}

/** True if this call took it off the list. Never throws. A field left behind is
 *  harmless: each path checks its own record before paying. */
export async function unparkPayout(ref: string): Promise<boolean> {
  try { return Number(await getRedis()?.hdel(WAITING_KEY, ref)) > 0; }
  catch (err) { console.error(`[Payouts] could not clear waiting payout ${ref}:`, err); return false; }
}

export async function parkedPayout<T>(ref: string): Promise<T | null> {
  return parse<T>(await getRedis()?.hget(WAITING_KEY, ref));
}

export async function waitingPayouts(): Promise<Record<string, Record<string, unknown>>> {
  const all = (await getRedis()?.hgetall(WAITING_KEY)) ?? {};
  return Object.fromEntries(Object.entries(all).map(([ref, raw]) => [ref, parse<Record<string, unknown>>(raw) ?? {}]));
}

/** True only while the pause is what holds this favour's payment. Never throws. */
export async function isPayoutWaiting(task: Pick<Task, "id" | "onChainId" | "donOnChainId" | "settlementTx" | "escrowV2RefundTx">): Promise<boolean> {
  if (task.settlementTx || task.escrowV2RefundTx) return false;
  try {
    const redis = getRedis();
    if (!redis || await serverPayoutsOpen()) return false;
    const refs = [`pots:${task.id}`];
    if (task.onChainId != null) refs.push(`escrow:${task.onChainId}`);
    if (task.donOnChainId != null) refs.push(`don:${task.donOnChainId}`);
    for (const ref of refs) if (await redis.hexists(WAITING_KEY, ref)) return true;
  } catch (err) { console.error("[Payouts] waiting check failed:", err); }
  return false;
}
