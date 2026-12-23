/**
 * Payout switches and held payments. DRAFT, 23 December 2026: never run on live data.
 *
 * It never signs, never sends and never uses a wallet key. With no --apply it
 * only reads. With --apply it shows one change and waits for one typed line.
 *
 *   npx tsx scripts/payout-ops.ts                              everything, read only
 *   npx tsx scripts/payout-ops.ts close-all                    stop helper and campaign payouts
 *   npx tsx scripts/payout-ops.ts open-helpers                 open server payments to helpers
 *   npx tsx scripts/payout-ops.ts open-campaign <id> <build>   open one campaign for one build
 *   npx tsx scripts/payout-ops.ts first-nonce <payout wallet address>
 *   npx tsx scripts/payout-ops.ts paid <escrow id> <payment number>
 *   npx tsx scripts/payout-ops.ts not-paid <escrow id> <helper address>   two typed lines, see below
 *   npx tsx scripts/payout-ops.ts checked <list entry>         take a bond or release entry off the list
 *   npx tsx scripts/payout-ops.ts prepare-undo <commit>        BEFORE an undo: close payouts and hold every old favour
 *   npx tsx scripts/payout-ops.ts end-undo <commit>            after that fixed build is live again: lift the holds
 *
 * UNDO. Older builds do not know the pause, so closing it is not enough. They do
 * respect a run lock on a favour. prepare-undo closes payouts, sets a lock with no
 * end on every old favour, reads it all back, and only then prints the rollback
 * command. It never rolls back itself. Go back to 501160a or 8158fe1 only.
 *
 * not-paid is the only command that lets money go out again. It needs proof:
 * every transaction the server wallet ever made, with no number missing and none
 * still on its way, and no payment to this helper that another record does not
 * explain. If anything cannot be read or proved, it refuses and the favour stays held.
 */
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { createPublicClient, decodeEventLog, decodeFunctionData, erc20Abi, http, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, TransactionReceiptNotFoundError, type Hex } from "viem";
import { worldchain } from "viem/chains";
import { SERVER_PAYOUTS_KEY, WAITING_KEY } from "../src/lib/server-payouts";
import { NEEDS_PERSON_SET } from "../src/lib/needs-person";
import { unlockKeys } from "../src/lib/unlock-payout-safety";
import { CAMPAIGNS } from "../src/lib/campaigns";

const USDC = "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1";
const HASH = /^0x[0-9a-fA-F]{64}$/, WALLET = /^0x[0-9a-fA-F]{40}$/;
const LEGACY_RELEASED = 2;
const RELEASE_ABI = parseAbi(["function releasePayment(uint256 id)"]);
const LIVE = "https://world-relay.vercel.app/api/health";
/** Builds that respect the run lock and send at most once per saved transfer. Older ones can pay twice. */
const UNDO_FLOOR = ["501160a", "8158fe1"];
const UNDO_HOLD = "undo-hold";
const EXPLORER = "https://worldchain-mainnet.explorer.alchemy.com/api";

export type Store = {
  get(k: string): Promise<unknown>;
  hgetall(k: string): Promise<Record<string, unknown> | null>;
  smembers(k: string): Promise<string[]>;
  scard(k: string): Promise<number>;
  scan(cursor: string | number, o: { match: string; count: number }): Promise<[string | number, string[]]>;
  eval(s: string, keys: string[], args: string[]): Promise<unknown>;
};
/** One transaction the wallet signed, as the chain has it. */
export type Sent = { nonce: number; hash: string; ok: boolean; to: string | null; input: string };
/** Every read throws if it cannot tell. A failed read is never "not paid". */
export type Chain = {
  /** Null if the chain has no such payment or it failed for good. */
  finalTransfers(hash: string): Promise<Array<{ from: string; to: string; units: bigint }> | null>;
  /** claimant is the server wallet that took the reward for the helper. payout is the reward after fees. */
  escrow(id: number): Promise<{ address: string; status: number; claimant: string; bounty: bigint; payout: bigint }>;
  /** What the wallet signed, and how many numbers it has used: final, latest and pending. */
  history(wallet: string): Promise<{ sent: Sent[]; final: number; latest: number; pending: number }>;
  /** The commit the live app reports, or null if it reports none. */
  liveRevision(): Promise<string | null>;
  /** The next number, or null while a transaction of this wallet is still pending. */
  nextNonce(address: string): Promise<number | null>;
};
type Row = { released?: boolean; forwarded?: boolean; forwardTx?: string | null; lastForwardTx?: string | null; forwardRecipient?: string; forwardBytes?: string };
type Change = { say: string; type: string; second?: { say: string; type: string }; apply: () => Promise<boolean>; after?: string };
class Refused extends Error {}

const parse = <T,>(raw: unknown): T | null => {
  if (typeof raw !== "string") return (raw ?? null) as T | null;
  try { return JSON.parse(raw) as T; } catch { return null; }
};
const short = (a?: string | null) => (a ? `${a.slice(0, 6)}...${a.slice(-4)}` : "none");

/** Writes only if the record is still the one that was shown. The store client can
 *  send one write twice. KEYS[3] marks this write as done, so the second is a yes. */
const SWAP = `
if redis.call('EXISTS', KEYS[3]) == 1 then return 1 end
local now = redis.call('GET', KEYS[1]) or ''
if now ~= ARGV[1] then return 0 end
if ARGV[2] == '' then redis.call('DEL', KEYS[1]) else redis.call('SET', KEYS[1], ARGV[2]) end
if ARGV[3] ~= '' then redis.call('SREM', KEYS[2], ARGV[3]) end
redis.call('SET', KEYS[3], '1', 'EX', 600)
return 1
`;
// Read as text inside the script, so a client that parses JSON cannot change it.
const RAW = "return redis.call('GET', KEYS[1]) or ''";
const text = async (db: Store, key: string) => {
  const raw = await db.eval(`return cjson.encode({v = (function() ${RAW} end)()})`, [key], []);
  return (parse<{ v: string }>(raw)?.v) ?? "";
};
const swap = async (db: Store, key: string, before: string, after: string, listed = "") =>
  Number(await db.eval(SWAP, [key, NEEDS_PERSON_SET, `payouts:op:${randomUUID()}`], [before, after, listed])) === 1;

type Favour = { id?: string; claimant?: string | null; bountyUsdc?: number; description?: string; settlementTx?: string | null; pendingRelease?: boolean; onChainId?: number | null };
async function favours(db: Store): Promise<Favour[]> {
  const all: Favour[] = [];
  for (const id of (await db.smembers("task_ids")).map(String)) {
    const t = parse<Favour>(await db.get(`task:${id}`));
    if (t) all.push({ ...t, id });
  }
  return all;
}
async function rowsOf<T>(db: Store, match: string, each: (key: string, row: T) => void) {
  let cursor: string | number = 0;
  do {
    const [next, keys] = await db.scan(cursor, { match, count: 200 });
    cursor = next;
    for (const key of keys) {
      if (match === "settle:*" ? !/^settle:\d+$/.test(key) : !/:(state|payout):0x/.test(key)) continue;
      const row = parse<T>(await db.get(key));
      if (row) each(key, row);
    }
  } while (String(cursor) !== "0");
}
/** Payment number to the record that already explains it, without this favour's own record. */
async function explained(db: Store, self: string, all: Favour[]): Promise<Map<string, string>> {
  const by = new Map<string, string>();
  const add = (h: unknown, name: string) => { if (typeof h === "string" && HASH.test(h)) by.set(h.toLowerCase(), name); };
  for (const t of all) add(t.settlementTx, `favour ${t.id}`);
  await rowsOf<Row>(db, "settle:*", (key, r) => { if (key !== self) for (const h of [r.forwardTx, r.lastForwardTx]) add(h, `escrow ${key.slice(7)}`); });
  await rowsOf<{ payTx?: string; settledHash?: string; signed?: { hash?: string } }>(db, "unlock:*", (_, r) => {
    for (const h of [r.payTx, r.settledHash, r.signed?.hash]) add(h, "a campaign payout");
  });
  return by;
}
/** The USDC payment inside a transaction, if it is one. */
function payment(t: Sent): { to: string; units: bigint } | null {
  if (t.to?.toLowerCase() !== USDC.toLowerCase()) return null;
  try {
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data: t.input as Hex });
    if (functionName === "transfer") return { to: args[0].toLowerCase(), units: args[1] };
    if (functionName === "transferFrom") return { to: args[1].toLowerCase(), units: args[2] };
  } catch { /* another call */ }
  return null;
}
function releases(t: Sent, escrow: string, id: number): boolean {
  if (!t.ok || t.to?.toLowerCase() !== escrow.toLowerCase()) return false;
  try { return decodeFunctionData({ abi: RELEASE_ABI, data: t.input as Hex }).args[0] === BigInt(id); } catch { return false; }
}
/** The number a saved signed transfer uses. Null if the bytes do not belong to it, or if
 *  another wallet signed them: then this wallet's history says nothing about it. */
async function numberOf(bytes: string | undefined, hash: string, wallet: string): Promise<number | null> {
  try {
    if (!bytes || keccak256(bytes as Hex) !== hash.toLowerCase()) return null;
    const signer = await recoverTransactionAddress({ serializedTransaction: bytes as never });
    return signer.toLowerCase() === wallet ? parseTransaction(bytes as Hex).nonce ?? 0 : null;
  } catch { return null; }
}
const usdc = (units: bigint) => Number(units) / 1e6;

/** Every old favour id any record knows. Too many is harmless. */
async function oldFavours(db: Store): Promise<string[]> {
  const ids = new Set<string>();
  for (const t of await favours(db)) if (t.onChainId != null) ids.add(String(t.onChainId));
  for (const f of Object.keys((await db.hgetall(WAITING_KEY)) ?? {})) if (f.startsWith("escrow:")) ids.add(f.slice(7));
  for (const m of (await db.smembers(NEEDS_PERSON_SET)).map(String)) if (/^\d+$/.test(m)) ids.add(m);
  await rowsOf<Row>(db, "settle:*", (key) => ids.add(key.slice(7)));
  return [...ids].sort((x, y) => Number(x) - Number(y));
}
/** A stop must always win, so this compares nothing. */
async function closeAll(db: Store) {
  for (const key of [SERVER_PAYOUTS_KEY, ...campaigns().map(unlockKeys.writerSwitch)]) {
    await db.eval("return redis.call('SET', KEYS[1], ARGV[1])", [key], ['{"open":false}']);
  }
}
async function undoHolds(db: Store): Promise<string[]> {
  const held: string[] = [];
  for (const id of await oldFavours(db)) if (await text(db, `settle:lock:${id}`) === UNDO_HOLD) held.push(id);
  return held;
}
const lockReason = (lock: string) => lock === UNDO_HOLD ? "An undo hold is on. Run end-undo after the fixed build is live." : "A payment run holds this favour now. Try again in 3 minutes.";

const campaigns = () => CAMPAIGNS.filter((c) => c.unlock).map((c) => c.id);

async function status(db: Store, out: (s: string) => void) {
  const isOpen = async (k: string) => parse<{ open?: unknown }>(await db.get(k))?.open === true;
  out(`Payments to helpers: ${await isOpen(SERVER_PAYOUTS_KEY) ? "OPEN" : "closed"}`);
  for (const id of campaigns()) {
    const inFlight = await db.scard(unlockKeys.sending(id));
    const s = parse<{ open?: unknown; build?: string }>(await db.get(unlockKeys.writerSwitch(id)));
    out(`Campaign ${id}: ${s?.open === true ? `OPEN for build ${s.build}` : "closed"}, ${inFlight} in flight`);
  }
  const undo = await undoHolds(db);
  if (undo.length) out(`UNDO HOLD ON: ${undo.length} old favours are not paid until you run end-undo (${undo.join(", ")})`);
  out(`Campaign payouts in the queue: ${await db.scard(unlockKeys.retry)}`);
  const waiting = Object.keys((await db.hgetall(WAITING_KEY)) ?? {});
  out(`Waiting for payouts to open: ${waiting.length}${waiting.length ? ` (${waiting.join(", ")})` : ""}`);
  const listed = (await db.smembers(NEEDS_PERSON_SET)).map(String).sort();
  out(`For a person to check: ${listed.length}${listed.length ? ` (${listed.join(", ")})` : ""}`);
  out("Old payments with no confirmed result:");
  let cursor: string | number = 0, seen = 0;
  do {
    const [next, keys] = await db.scan(cursor, { match: "settle:*", count: 200 });
    cursor = next;
    for (const key of keys) {
      if (!/^settle:\d+$/.test(key)) continue;
      const row = parse<Row>(await db.get(key));
      if (!row || row.forwarded) continue;
      seen++;
      out(`  ${key.slice(7)}: payment ${row.forwardTx ?? "none saved"}, earlier ${row.lastForwardTx ?? "none"}, helper ${short(row.forwardRecipient)}`);
    }
  } while (String(cursor) !== "0");
  if (!seen) out("  none");
}

async function plan(args: string[], db: Store, chain: Chain): Promise<Change> {
  const [cmd, a, b] = args;
  const need = (ok: unknown, why: string) => { if (!ok) throw new Refused(why); };

  if (cmd === "close-all") {
    return {
      say: `Stop payments to helpers and every campaign payout (${campaigns().join(", ")}).`, type: "STOP PAYOUTS",
      apply: async () => { await closeAll(db); return true; },
    };
  }
  if (cmd === "prepare-undo") {
    need(UNDO_FLOOR.includes((a ?? "").slice(0, 7)), `Name the build you go back to: ${UNDO_FLOOR.join(" or ")}. Any older build can pay twice.`);
    const ids = await oldFavours(db);
    return {
      say: `Close all payouts and hold ${ids.length} old favours, so build ${a.slice(0, 7)} cannot pay them.`, type: "PREPARE UNDO",
      apply: async () => {
        await closeAll(db);
        const busy: string[] = [];
        // Read the ids again: a favour can be new since the first read. Never
        // replace the lock of a run, because that run removes it when it ends.
        for (const id of await oldFavours(db)) {
          await db.eval("return redis.call('SET', KEYS[1], ARGV[1], 'NX') and 1 or 0", [`settle:lock:${id}`], [UNDO_HOLD]);
          if (await text(db, `settle:lock:${id}`) !== UNDO_HOLD) busy.push(id);
        }
        for (const key of [SERVER_PAYOUTS_KEY, ...campaigns().map(unlockKeys.writerSwitch)]) {
          need(parse<{ open?: unknown }>(await text(db, key))?.open === false, "Payouts did not read back as closed. DO NOT UNDO.");
        }
        need(!busy.length, `Payouts are closed, but a payment run still holds ${busy.join(", ")}. DO NOT UNDO yet. Run this again in 3 minutes.`);
        return true;
      },
      after: `Payouts are closed and every old favour is held. Now Oscar can go back to build ${a.slice(0, 7)}: npx vercel rollback <that deployment>
Still possible on that build, because it does not know the pause:
  an operator release from an escrow, which pays once by its contract
  the dispute bond, if the live settings name an oracle
  a bet result, if the live settings name a bet contract`,
    };
  }
  if (cmd === "end-undo") {
    const held = await undoHolds(db);
    need(held.length, "There is no undo hold.");
    const live = await chain.liveRevision();
    need(/^[0-9a-f]{7,40}$/.test(a ?? "") && !UNDO_FLOOR.includes(a.slice(0, 7)), "Name the fixed build that is live now. It must be one that knows the pause.");
    need(live, "The live app does not say which build it is. The holds stay.");
    need(live!.slice(0, 7) === a.slice(0, 7), `The live app is build ${live!.slice(0, 7)}, not ${a.slice(0, 7)}. The holds stay.`);
    return {
      say: `Lift the hold on ${held.length} old favours. The live build is ${a.slice(0, 7)}. Payouts stay closed.`, type: `END UNDO ON ${a.slice(0, 7)}`,
      apply: async () => {
        need(parse<{ open?: unknown }>(await text(db, SERVER_PAYOUTS_KEY))?.open === false, "Payouts are not closed. Run close-all first.");
        for (const id of held) await db.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0", [`settle:lock:${id}`], [UNDO_HOLD]);
        return true;
      },
    };
  }
  if (cmd === "open-helpers") {
    need(!(await undoHolds(db)).length, "An undo hold is on. Run end-undo after the fixed build is live.");
    const before = await text(db, SERVER_PAYOUTS_KEY);
    const n = Object.keys((await db.hgetall(WAITING_KEY)) ?? {}).length;
    return {
      say: `Open payments to helpers. The next hourly run can send ALL ${n} waiting payments.`, type: `OPEN ${n} WAITING`,
      apply: () => swap(db, SERVER_PAYOUTS_KEY, before, '{"open":true}'),
    };
  }
  if (cmd === "open-campaign") {
    need(campaigns().includes(a), `Unknown cash campaign. Use one of: ${campaigns().join(", ")}`);
    need(/^dpl_[A-Za-z0-9]+$/.test(b ?? ""), "Give the exact live build. It starts with dpl_");
    need(await db.scard(unlockKeys.sending(a)) === 0, "A payment of this campaign is still in flight. Check it first.");
    const key = unlockKeys.writerSwitch(a), before = await text(db, key);
    return { say: `Open campaign ${a} for build ${b}.`, type: `OPEN ${a}`, apply: () => swap(db, key, before, JSON.stringify({ open: true, build: b })) };
  }
  if (cmd === "first-nonce") {
    need(WALLET.test(a ?? ""), "Give the public address of the payout wallet.");
    const key = unlockKeys.nonce(worldchain.id, a);
    need(await text(db, key) === "", "This wallet already has a saved number. This script never resets one.");
    const next = await chain.nextNonce(a);
    need(next !== null, "This wallet has a transaction that is not confirmed. Wait and try again.");
    return { say: `Save ${next} as the next transaction number of ${short(a)}.`, type: `SAVE ${next}`, apply: () => swap(db, key, "", JSON.stringify({ next })) };
  }
  if (cmd === "paid" || cmd === "not-paid") {
    need(/^\d+$/.test(a ?? ""), "Give the escrow id from the list.");
    const key = `settle:${a}`, before = await text(db, key), row = parse<Row>(before || null);
    need(!row?.forwarded, "This payment is already closed as paid.");
    const all = await favours(db), mine = all.filter((t) => t.onChainId != null && String(t.onChainId) === a);
    const favour = mine[0], helper = favour?.claimant?.toLowerCase() ?? "";
    need(mine.length === 1 && WALLET.test(helper), "No single favour with a helper belongs to this escrow id.");
    need(!favour.settlementTx, "This favour already has a saved payment.");
    need(!row?.forwardRecipient || row.forwardRecipient === helper, "The saved helper is another person than the helper of this favour.");
    const lock = await text(db, `settle:lock:${a}`);
    need(lock === "", lockReason(lock));
    const escrow = await chain.escrow(Number(a)), server = escrow.claimant.toLowerCase();
    const known = await explained(db, key, all);
    const name = `Favour ${a} "${(favour.description ?? "").slice(0, 40)}"`;
    if (cmd === "paid") {
      need(HASH.test(b ?? ""), "Give the full payment number from the chain.");
      const moved = await chain.finalTransfers(b);
      need(moved, "The chain does not show this payment as final and successful.");
      need(moved!.length === 1, "This payment does not hold exactly one USDC transfer.");
      const [{ from, to, units }] = moved!;
      need(to.toLowerCase() === helper, "This payment went to another person than the helper of this favour.");
      need(!known.has(b.toLowerCase()), `This payment already belongs to ${known.get(b.toLowerCase())}.`);
      need(units >= escrow.payout && units <= escrow.bounty, `This payment is ${usdc(units)} USDC. The reward is ${usdc(escrow.bounty)} USDC, or ${usdc(escrow.payout)} after fees.`);
      let risk = "";
      // Another saved transfer that can still land would pay the helper again.
      for (const h of [row?.forwardTx, row?.lastForwardTx]) {
        if (!h || !HASH.test(h) || h.toLowerCase() === b.toLowerCase()) continue;
        const { sent, final } = await chain.history(server), found = sent.find((t) => t.hash.toLowerCase() === h.toLowerCase());
        need(!found?.ok, "The chain shows another saved payment for this favour. Use that number.");
        const number = found ? found.nonce : await numberOf(row?.forwardBytes, h, server);
        // An old row without bytes: nothing can prove it, and "paid" is its only way out. The person reads the risk.
        need(number === null ? !row?.forwardBytes : number < final, "Another saved payment for this favour can still land. Closing now could mean two payments.");
        if (number === null) risk = ` WARNING: an older saved payment ${short(h)} is unknown to the chain and could still land.`;
      }
      const after = { released: true, forwarded: false, forwardTx: b.toLowerCase(), forwardRecipient: helper };
      return {
        say: `${name}: close as paid. ${usdc(units)} USDC went to ${short(helper)} from ${from.toLowerCase() === server ? "the server wallet" : `another wallet, ${short(from)}`}. Nothing is sent.${risk}`, type: `PAID ${a}`,
        apply: () => swap(db, key, before, JSON.stringify(after), a),
      };
    }
    need(WALLET.test(b ?? ""), "Give the helper's address.");
    need(b.toLowerCase() === helper, "This is not the helper of this favour.");
    need(favour.pendingRelease === true, "This favour does not wait for a payment, so the hourly run would not send one.");
    need(escrow.status === LEGACY_RELEASED, "The escrow does not show as released, so this record would be wrong.");
    const { sent, final, latest, pending } = await chain.history(server);
    need(final === latest && latest === pending, "The server wallet has a transaction that is not final yet. Try again later.");
    need(sent.length === final && new Set(sent.map((t) => t.nonce)).size === final && sent.every((t) => t.nonce >= 0 && t.nonce < final),
      "The history of the server wallet is not complete, so it proves nothing.");
    need(sent.some((t) => releases(t, escrow.address, Number(a))), "The server wallet did not release this escrow, so its history does not show who paid.");
    for (const h of [row?.forwardTx, row?.lastForwardTx]) {
      if (!h || !HASH.test(h)) continue;
      const found = sent.find((t) => t.hash.toLowerCase() === h.toLowerCase());
      need(!found?.ok, "The chain shows a saved payment for this favour. Use paid instead.");
      if (found) continue; // on chain and failed for good
      const number = await numberOf(row?.forwardBytes, h, server);
      need(number !== null && number < final, "The chain does not know a saved payment. It can still land, so this cannot be marked as not paid.");
    }
    const other = sent.find((t) => t.ok && payment(t)?.to === helper && !known.has(t.hash.toLowerCase()));
    need(!other, `The server wallet sent this helper ${other && usdc(payment(other)!.units)} USDC in ${other?.hash}, and no record explains it. If it is this favour, use paid.`);
    const after = { released: true, forwarded: false, forwardTx: null, forwardRecipient: helper };
    return {
      say: `${name}: not paid. All ${final} transactions of the server wallet were read. None is an unexplained payment to ${short(helper)}. The next hourly run can pay ${usdc(escrow.payout)} USDC ONCE, if payments to helpers are open.`, type: `NOT PAID ${a}`,
      second: { say: "This lets money go out. If the helper already has it, they get it twice. Look up the helper on the explorer yourself first.", type: `PAY ${usdc(escrow.payout)} USDC TO ${helper.slice(-4)}` },
      apply: () => swap(db, key, before, JSON.stringify(after), a),
    };
  }
  if (cmd === "checked") {
    need((await db.smembers(NEEDS_PERSON_SET)).map(String).includes(a), "This entry is not on the list.");
    need(!/^\d+$/.test(a), "For an escrow id use paid or not-paid.");
    return { say: `Take ${a} off the list. Its once-only mark stays, so nothing is sent again.`, type: `CHECKED ${a}`, apply: async () => Number(await db.eval("return redis.call('SREM', KEYS[1], ARGV[1])", [NEEDS_PERSON_SET], [a])) === 1 };
  }
  throw new Refused("Unknown command. Open the file to see the list.");
}

export async function run(argv: string[], db: Store, chain: Chain, out: (s: string) => void, ask: (q: string) => Promise<string>): Promise<number> {
  const apply = argv.includes("--apply");
  const args = argv.filter((x) => x !== "--apply");
  if (!args.length || args[0] === "status") { await status(db, out); return 0; }
  try {
    const change = await plan(args, db, chain);
    out(change.say);
    if (change.second) out(change.second.say);
    if (!apply) { out("Dry run. Nothing changed. Add --apply to do it."); return 0; }
    for (const line of [change.type, ...(change.second ? [change.second.type] : [])]) {
      if ((await ask(`Type ${line} to confirm: `)).trim() !== line) { out("Not confirmed. Nothing changed."); return 1; }
    }
    if (!await change.apply()) { out("The record changed while you were reading. Nothing changed. Run it again."); return 1; }
    out("Done. The state now:");
    await status(db, out);
    if (change.after) out(change.after);
    return 0;
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    out(`Refused: ${err.message}`);
    return 1;
  }
}

function liveChain(): Chain {
  const pub = createPublicClient({ chain: worldchain, transport: http("https://worldchain-mainnet.g.alchemy.com/public") });
  return {
    async finalTransfers(hash) {
      const receipt = await pub.getTransactionReceipt({ hash: hash as `0x${string}` }).catch((err) => {
        if (err instanceof TransactionReceiptNotFoundError) return null;
        throw err; // a failed read is not "not paid"
      });
      if (!receipt) return null;
      const final = await pub.getBlock({ blockTag: "finalized" });
      if (receipt.blockNumber > final.number) throw new Refused("This payment is on chain but not final yet. Try again later.");
      if (receipt.status !== "success") return null;
      return receipt.logs.filter((l) => l.address.toLowerCase() === USDC.toLowerCase()).flatMap((l) => {
        try {
          const e = decodeEventLog({ abi: erc20Abi, data: l.data, topics: l.topics });
          return e.eventName === "Transfer" ? [{ from: e.args.from, to: e.args.to, units: e.args.value }] : [];
        } catch { return []; }
      });
    },
    async escrow(id) {
      const { ESCROW_ADDRESS, getEscrowTask } = await import("../src/lib/escrow");
      const task = await getEscrowTask(id);
      if (!task) throw new Error("the escrow could not be read");
      const rate = (functionName: "feeRate" | "communityRate") => pub.readContract({
        address: ESCROW_ADDRESS, abi: parseAbi(["function feeRate() view returns (uint256)", "function communityRate() view returns (uint256)"]), functionName });
      const [fee, community] = [await rate("feeRate"), await rate("communityRate")], full = BigInt(10000);
      return { address: ESCROW_ADDRESS, status: Number(task.status), claimant: task.claimant, bounty: task.bounty,
        payout: task.bounty - (task.bounty * fee) / full - (task.bounty * community) / full };
    },
    // Public reads only. The explorer names the transactions, the wallet's own
    // count on the chain proves that none is missing.
    async history(wallet) {
      const address = wallet as Hex, count = (o: object) => pub.getTransactionCount({ address, ...o } as never);
      const block = await pub.getBlock({ blockTag: "finalized" });
      const [final, latest, pending] = [await count({ blockNumber: block.number }), await count({ blockTag: "latest" }), await count({ blockTag: "pending" })];
      const sent = new Map<number, Sent>();
      for (let page = 1; page <= 10; page++) {
        const reply = await fetch(`${EXPLORER}?module=account&action=txlist&address=${wallet}&startblock=0&endblock=${block.number}&sort=asc&page=${page}&offset=1000`);
        if (!reply.ok) throw new Error("the explorer did not answer");
        const { result } = await reply.json() as { result: Array<Record<string, string>> };
        if (!Array.isArray(result)) throw new Error("the explorer answer was not a list");
        for (const t of result) {
          if (t.from?.toLowerCase() !== wallet.toLowerCase()) continue;
          if (!HASH.test(t.hash) || !/^\d+$/.test(t.nonce) || !/^0x/.test(t.input) || !/^[01]$/.test(t.isError)) throw new Error("the explorer answer has another form");
          sent.set(Number(t.nonce), { nonce: Number(t.nonce), hash: t.hash, ok: t.isError === "0", to: t.to || null, input: t.input });
        }
        if (result.length < 1000) break;
      }
      return { sent: [...sent.values()], final, latest, pending };
    },
    async liveRevision() {
      const reply = await fetch(LIVE, { cache: "no-store" });
      const { revision } = await reply.json() as { revision?: unknown };
      return typeof revision === "string" && /^[0-9a-f]{7,40}$/.test(revision) ? revision : null;
    },
    async nextNonce(address) {
      const [latest, pending] = await Promise.all((["latest", "pending"] as const).map((blockTag) =>
        pub.getTransactionCount({ address: address as `0x${string}`, blockTag })));
      return latest === pending ? latest : null;
    },
  };
}

async function main() {
  const { config } = await import("dotenv");
  config({ path: resolve(__dirname, "../.env.local"), quiet: true });
  const { Redis } = await import("@upstash/redis");
  const [url, token] = [process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN];
  if (!url || !token) throw new Error("the store settings are missing");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.exitCode = await run(process.argv.slice(2), new Redis({ url, token }) as unknown as Store, liveChain(), console.log, (q) => rl.question(q));
  } finally { rl.close(); }
}

if (process.argv[1]?.endsWith("payout-ops.ts")) {
  // Only the kind of error: a client error can carry the store address or a token.
  main().catch((err) => { console.error(`Stopped: ${err instanceof Error ? err.name : "error"}. Nothing more was done.`); process.exitCode = 1; });
}
