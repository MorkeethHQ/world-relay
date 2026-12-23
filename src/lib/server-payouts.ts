import { getRedis } from "./redis";
import type { Task } from "./types";

// ONE PAUSE for every payment the server signs to a helper or as a bond.
//
//   payouts:server   {"open":true}   only an operator writes it, no build does
//                    {"open":false,"only":"escrow:7","task","record","to","units"}
//                    opens that one payment and no other, and only while the favour,
//                    the helper, their World ID person and the amount are still the
//                    ones a person was shown (see recordOf)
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

/** One reading of all that decides who is paid for a favour, as one text. The person
 *  who opens a payment is shown this text, and the payment compares it again. The
 *  World ID person is empty while the wallet stands for itself. */
export const RECORD_LUA = `
local function recordOf(id)
  local raw = redis.call('GET', 'task:' .. id)
  if not raw then return nil end
  local ok, t = pcall(cjson.decode, raw)
  if not ok or type(t) ~= 'table' then return nil end
  local function s(v) if v == nil or v == cjson.null or type(v) == 'table' then return '' end return tostring(v) end
  local who, person = s(t.claimant), ''
  local p = redis.call('GET', 'verified:' .. string.lower(who)) or redis.call('GET', 'verified:' .. who)
  if p then
    local good, d = pcall(cjson.decode, p)
    if not good or type(d) ~= 'table' then return nil end
    person = s(d.nullifier)
    if string.lower(person) == string.lower(who) then person = '' end
  end
  return cjson.encode({ s(t.id), s(t.description), who, person, s(t.bountyUsdc), s(t.poster), s(t.claimId), s(t.proofSubmissionId),
    s(t.onChainId), s(t.escrowV2Address), s(t.escrowV2Version), s(t.pendingRelease), s(t.settlementTx) })
end
`;
/** Places in the text of recordOf. */
export const RECORD = { id: 0, title: 1, helper: 2, person: 3 } as const;

/** For a write that must read the switch in the same step as its reservation. */
export const PAYOUTS_OPEN_LUA = RECORD_LUA + `
local function payoutsOpen(k, ref, to, units)
  local raw = redis.call('GET', k)
  if not raw then return false end
  local ok, v = pcall(cjson.decode, raw)
  if not ok or type(v) ~= 'table' then return false end
  if v.open == true then return true end
  if ref == nil or v.only ~= ref or type(v.task) ~= 'string' or type(v.record) ~= 'string' or type(v.to) ~= 'string' then return false end
  if to == nil or string.lower(to) ~= string.lower(v.to) then return false end
  if units ~= nil and units ~= '' and units ~= v.units then return false end
  return recordOf(v.task) == v.record
end
`;

function parse<T>(raw: unknown): T | null {
  if (typeof raw !== "string") return (raw ?? null) as T | null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

/** What is about to be paid: its name in the waiting list, the wallet, and the amount if this step moves it. */
export type OnePayment = { ref: string; to: string; units?: bigint | string };

/** Without a payment, only a full opening counts. */
export async function serverPayoutsOpen(one?: OnePayment): Promise<boolean> {
  try {
    const redis = getRedis();
    if (!redis) return false;
    const now = parse<{ open?: unknown; only?: unknown }>(await redis.get(SERVER_PAYOUTS_KEY));
    if (now?.open === true) return true;
    if (!one || now?.only !== one.ref) return false;
    return Number(await redis.eval(PAYOUTS_OPEN_LUA + "return payoutsOpen(KEYS[1], ARGV[1], ARGV[2], ARGV[3]) and 1 or 0",
      [SERVER_PAYOUTS_KEY], [one.ref, one.to, String(one.units ?? "")])) === 1;
  } catch (err) {
    console.error("[Payouts] the switch could not be read, so payouts stay closed:", err);
    return false;
  }
}

/** The one payment that is opened, by name only. The payment itself still checks the record. */
export async function openedPayment(): Promise<string | null> {
  try {
    const only = parse<{ only?: unknown }>(await getRedis()?.get(SERVER_PAYOUTS_KEY))?.only;
    return typeof only === "string" ? only : null;
  } catch { return null; }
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
