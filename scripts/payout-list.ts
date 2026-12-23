import { DEADLINE_PASSED, NEEDS_PERSON_SET, NEEDS_PERSON_WHY, OTHER_WALLET } from "../src/lib/needs-person";
import { WAITING_KEY } from "../src/lib/server-payouts";

// Every payment from our wallet that is approved, held or unclear, in one list.
// It is built from the favours themselves. A payment that failed for a reason
// nobody thought of is still an approved favour without a payment, so it shows.

export type Reader = {
  get(k: string): Promise<unknown>;
  hgetall(k: string): Promise<Record<string, unknown> | null>;
  smembers(k: string): Promise<unknown[]>;
  scan(cursor: string | number, o: { match: string; count: number }): Promise<[string | number, string[]]>;
};
export type Favour = {
  id: string; claimant?: string | null; bountyUsdc?: number; description?: string; settlementTx?: string | null;
  escrowV2RefundTx?: string | null; escrowV2Address?: string | null; poster?: string; pendingRelease?: boolean; onChainId?: number | null; donOnChainId?: number | null;
};
export type Row = { released?: boolean; forwarded?: boolean; forwardTx?: string | null; lastForwardTx?: string | null; forwardRecipient?: string; forwardBytes?: string; forwardUnits?: string };
/** ref is what open-one takes. sends: the hourly job can send it once payouts open. person: somebody must look first or too. */
export type Held = { ref: string; favour: Favour | null; sends: boolean; person: boolean; shared?: boolean; why: string };

const WALLET = /^0x[0-9a-fA-F]{40}$/;
export const parse = <T,>(raw: unknown): T | null => {
  if (typeof raw !== "string") return (raw ?? null) as T | null;
  try { return JSON.parse(raw) as T; } catch { return null; }
};
export const short = (a?: string | null) => (a ? `${a.slice(0, 6)}...${a.slice(-4)}` : "none");

export async function favours(db: Reader): Promise<Favour[]> {
  const all: Favour[] = [];
  for (const id of (await db.smembers("task_ids")).map(String)) {
    const t = parse<Favour>(await db.get(`task:${id}`));
    if (t) all.push({ ...t, id });
  }
  return all;
}

export async function eachKey(db: Reader, match: string, want: RegExp, each: (key: string) => Promise<void> | void) {
  let cursor: string | number = 0;
  do {
    const [next, keys] = await db.scan(cursor, { match, count: 200 });
    cursor = next;
    for (const key of keys) if (want.test(key)) await each(key);
  } while (String(cursor) !== "0");
}

const UNKNOWN: Array<[RegExp, string]> = [
  [/^\d+$/, "a payment may have been sent and its number is not known"],
  [/^bond/, "a bond may have been sent and its result is not known"],
  [/^release:/, "an approved release could not be sent"],
];

export async function heldPayments(db: Reader): Promise<Held[]> {
  const all = await favours(db);
  const listed = new Set((await db.smembers(NEEDS_PERSON_SET)).map(String));
  const reasons = (await db.hgetall(NEEDS_PERSON_WHY)) ?? {};
  const waiting = Object.keys((await db.hgetall(WAITING_KEY)) ?? {});
  const why = (m: string) => (typeof reasons[m] === "string" ? reasons[m] as string : UNKNOWN.find(([r]) => r.test(m))?.[1] ?? "not known");

  const ids = new Set([...listed].filter((m) => /^\d+$/.test(m)));
  for (const ref of waiting) if (/^escrow:\d+$/.test(ref)) ids.add(ref.slice(7));
  for (const t of all) if (t.onChainId != null && t.pendingRelease === true) ids.add(String(t.onChainId));
  const rows = new Map<string, Row>();
  await eachKey(db, "settle:*", /^settle:\d+$/, async (key) => {
    const row = parse<Row>(await db.get(key)), id = key.slice(7);
    if (!row) return;
    rows.set(id, row);
    if (!row.forwarded) ids.add(id);
  });

  const out: Held[] = [];
  for (const id of [...ids].sort((a, b) => Number(a) - Number(b))) {
    const mine = all.filter((t) => t.onChainId != null && String(t.onChainId) === id), row = rows.get(id), person = listed.has(id);
    /** Why the hourly job sends nothing for this favour, or null if it can. */
    const stopOf = (t: Favour): string | null => t.settlementTx || row?.forwarded ? "it is paid already"
      : !WALLET.test(t.claimant ?? "") ? "the favour has no helper"
      : t.pendingRelease !== true ? "the favour is not marked as waiting for a payment, so the hourly job skips it"
      : row?.forwardTx === "needs-person" || (row && !row.forwardRecipient) ? why(id)
      : row && row.forwardRecipient !== t.claimant!.toLowerCase() ? "another helper is saved for this payment"
      : person && [DEADLINE_PASSED, OTHER_WALLET].includes(why(id)) ? why(id)
      : null;
    // The job asks for each favour. If two share one escrow, one payment can still go out.
    const favour = mine.find((t) => !stopOf(t)) ?? mine[0] ?? null, shared = mine.length > 1;
    if (!person && (row?.forwarded || favour?.settlementTx)) continue; // paid. The hourly job only saves the number.
    const stop = favour ? stopOf(favour) : "no favour belongs to this escrow";
    const reason = stop ?? (person ? why(id) : "approved and not paid yet");
    out.push({ ref: `escrow:${id}`, favour, sends: !stop, shared, person: person || shared || !!stop, why: shared ? `${mine.length} favours have this escrow, and it can pay once. ${reason}` : reason });
  }
  for (const ref of waiting.filter((r) => !r.startsWith("escrow:")).sort()) {
    const [kind, id] = [ref.slice(0, ref.indexOf(":")), ref.slice(ref.indexOf(":") + 1)];
    const favour = all.find((t) => (kind === "pots" ? t.id === id : t.donOnChainId != null && String(t.donOnChainId) === id)) ?? null;
    if (favour?.settlementTx) continue;
    const stop = kind !== "pots" && kind !== "don" ? "this kind of payment is not known" : kind === "pots" && !favour ? "the favour is gone"
      : favour?.escrowV2RefundTx ? "the money went back to the poster" : null;
    out.push({ ref, favour, sends: !stop, person: !!stop, why: stop ?? (kind === "don" ? "a bet result waits" : "an approved release waits") });
  }
  for (const m of [...listed].filter((x) => !/^\d+$/.test(x)).sort()) {
    out.push({ ref: m, favour: all.find((t) => t.id === m.slice(m.indexOf(":") + 1)) ?? null, sends: false, person: true, why: why(m) });
  }
  return out;
}

/** One line a person can read. */
export const describe = ({ ref, favour, why }: Held) =>
  `${ref}  ${favour ? `"${(favour.description ?? "no title").slice(0, 40)}", ${favour.bountyUsdc ?? "?"} USDC, helper ${short(favour.claimant)}` : "no favour found"}: ${why}`;
