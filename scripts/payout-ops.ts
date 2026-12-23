/**
 * Payout switches and held payments. DRAFT, 23 December 2026: never run on live data.
 *
 * It never signs, never sends and never reads a wallet key. With no --apply it
 * only reads. With --apply it shows one change and waits for one typed line.
 *
 *   npx tsx scripts/payout-ops.ts                              everything, read only
 *   npx tsx scripts/payout-ops.ts close-all                    stop helper and campaign payouts
 *   npx tsx scripts/payout-ops.ts open-helpers                 open server payments to helpers
 *   npx tsx scripts/payout-ops.ts open-campaign <id> <build>   open one campaign for one build
 *   npx tsx scripts/payout-ops.ts first-nonce <payout wallet address>
 *   npx tsx scripts/payout-ops.ts paid <escrow id> <payment number>
 *   npx tsx scripts/payout-ops.ts not-paid <escrow id> <helper address>
 *   npx tsx scripts/payout-ops.ts checked <list entry>         take a bond, release or task entry off the list
 */
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { createPublicClient, decodeEventLog, erc20Abi, http, TransactionReceiptNotFoundError } from "viem";
import { worldchain } from "viem/chains";
import { SERVER_PAYOUTS_KEY, WAITING_KEY } from "../src/lib/server-payouts";
import { NEEDS_PERSON_SET } from "../src/lib/needs-person";
import { unlockKeys } from "../src/lib/unlock-payout-safety";
import { CAMPAIGNS } from "../src/lib/campaigns";

const USDC = "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1";
const HASH = /^0x[0-9a-fA-F]{64}$/, WALLET = /^0x[0-9a-fA-F]{40}$/;
const LEGACY_RELEASED = 2;

export type Store = {
  get(k: string): Promise<unknown>;
  hgetall(k: string): Promise<Record<string, unknown> | null>;
  smembers(k: string): Promise<string[]>;
  scard(k: string): Promise<number>;
  scan(cursor: string | number, o: { match: string; count: number }): Promise<[string | number, string[]]>;
  eval(s: string, keys: string[], args: string[]): Promise<unknown>;
};
export type Chain = {
  /** Null if the chain has no such payment or it failed for good. Throws if it cannot tell. */
  finalTransfers(hash: string): Promise<Array<{ to: string; units: bigint }> | null>;
  escrowStatus(id: number): Promise<number>;
  /** The next number, or null while a transaction of this wallet is still pending. */
  nextNonce(address: string): Promise<number | null>;
};
type Row = { released?: boolean; forwarded?: boolean; forwardTx?: string | null; lastForwardTx?: string | null; forwardRecipient?: string; forwardBytes?: string; direct?: string };
type Change = { say: string; type: string; apply: () => Promise<boolean> };
class Refused extends Error {}

const parse = <T,>(raw: unknown): T | null => {
  if (typeof raw !== "string") return (raw ?? null) as T | null;
  try { return JSON.parse(raw) as T; } catch { return null; }
};
const short = (a?: string | null) => (a ? `${a.slice(0, 6)}...${a.slice(-4)}` : "none");

/** Writes only if the record is still the one that was shown. */
const SWAP = `
local now = redis.call('GET', KEYS[1]) or ''
if now ~= ARGV[1] then return 0 end
if ARGV[2] == '' then redis.call('DEL', KEYS[1]) else redis.call('SET', KEYS[1], ARGV[2]) end
if ARGV[3] ~= '' then redis.call('SREM', KEYS[2], ARGV[3]) end
return 1
`;
// Read as text inside the script, so a client that parses JSON cannot change it.
const RAW = "return redis.call('GET', KEYS[1]) or ''";
const text = async (db: Store, key: string) => {
  const raw = await db.eval(`return cjson.encode({v = (function() ${RAW} end)()})`, [key], []);
  return (parse<{ v: string }>(raw)?.v) ?? "";
};
const swap = async (db: Store, key: string, before: string, after: string, listed = "") =>
  Number(await db.eval(SWAP, [key, NEEDS_PERSON_SET], [before, after, listed])) === 1;

const campaigns = () => CAMPAIGNS.filter((c) => c.unlock).map((c) => c.id);

async function status(db: Store, out: (s: string) => void) {
  const isOpen = async (k: string) => parse<{ open?: unknown }>(await db.get(k))?.open === true;
  out(`Payments to helpers: ${await isOpen(SERVER_PAYOUTS_KEY) ? "OPEN" : "closed"}`);
  for (const id of campaigns()) {
    const inFlight = await db.scard(unlockKeys.sending(id));
    const s = parse<{ open?: unknown; build?: string }>(await db.get(unlockKeys.writerSwitch(id)));
    out(`Campaign ${id}: ${s?.open === true ? `OPEN for build ${s.build}` : "closed"}, ${inFlight} in flight`);
  }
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
      if (!/^settle:(\d+|task:.+)$/.test(key)) continue;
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
      apply: async () => {
        // No comparison here: a stop must always win.
        for (const key of [SERVER_PAYOUTS_KEY, ...campaigns().map(unlockKeys.writerSwitch)]) {
          await db.eval("return redis.call('SET', KEYS[1], ARGV[1])", [key], ['{"open":false}']);
        }
        return true;
      },
    };
  }
  if (cmd === "open-helpers") {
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
    need(await text(db, `settle:lock:${a}`) === "", "A payment run holds this favour now. Try again in 3 minutes.");
    if (cmd === "paid") {
      need(HASH.test(b ?? ""), "Give the full payment number from the chain.");
      const moved = await chain.finalTransfers(b);
      need(moved, "The chain does not show this payment as final and successful.");
      need(moved!.length === 1, "This payment does not hold exactly one USDC transfer.");
      need(!row?.forwardRecipient || row.forwardRecipient === moved![0].to.toLowerCase(), "This payment went to another person than the saved helper.");
      const after = { released: true, forwarded: false, forwardTx: b.toLowerCase(), forwardRecipient: moved![0].to.toLowerCase() };
      return {
        say: `Favour ${a}: close as paid. ${Number(moved![0].units) / 1e6} USDC went to ${short(moved![0].to)}. Nothing is sent.`, type: `PAID ${a}`,
        apply: () => swap(db, key, before, JSON.stringify(after), a),
      };
    }
    need(WALLET.test(b ?? ""), "Give the helper's address.");
    need(!row?.forwardRecipient || row.forwardRecipient === b.toLowerCase(), "The saved helper is another person.");
    need(!row?.forwardBytes, "A signed transfer is saved for this favour. It can still land, so it cannot be marked as not paid.");
    for (const h of [row?.forwardTx, row?.lastForwardTx]) {
      need(!h || !HASH.test(h) || !await chain.finalTransfers(h), "The chain shows a saved payment for this favour. Use paid instead.");
    }
    if (row?.direct) {
      return { say: `Favour ${a}: the direct script did not pay. Clear its record so it can be paid ONCE more.`, type: `NOT PAID ${a}`, apply: () => swap(db, key, before, "", a) };
    }
    need(await chain.escrowStatus(Number(a)) === LEGACY_RELEASED, "The escrow does not show as released, so this record would be wrong.");
    const after = { released: true, forwarded: false, forwardTx: null, forwardRecipient: b.toLowerCase() };
    return {
      say: `Favour ${a}: not paid. The next hourly run can pay ${short(b)} ONCE, if payments to helpers are open.`, type: `NOT PAID ${a}`,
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
    if (!apply) { out("Dry run. Nothing changed. Add --apply to do it."); return 0; }
    if ((await ask(`Type ${change.type} to confirm: `)).trim() !== change.type) { out("Not confirmed. Nothing changed."); return 1; }
    if (!await change.apply()) { out("The record changed while you were reading. Nothing changed. Run it again."); return 1; }
    out("Done. The state now:");
    await status(db, out);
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
          return e.eventName === "Transfer" ? [{ to: e.args.to, units: e.args.value }] : [];
        } catch { return []; }
      });
    },
    async escrowStatus(id) {
      const { getEscrowTask } = await import("../src/lib/escrow");
      const task = await getEscrowTask(id);
      if (!task) throw new Error("the escrow could not be read");
      return Number(task.status);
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
