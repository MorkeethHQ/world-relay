// The operator script against a throwaway Redis and a fake chain. No network.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HAS_REDIS, startRedis } from "./helpers/throwaway-redis";
import { run, type Chain, type Store } from "../../scripts/payout-ops";

const HELPER = "0x" + "34".repeat(20), HASH = "0x" + "9".repeat(64), CAMPAIGN = "comeback-2026";
let db: Awaited<ReturnType<typeof startRedis>>;
const store: Store = {
  get: (k) => db.raw("GET", k),
  hgetall: async (k) => { const f = await db.raw("HGETALL", k) as string[]; return Object.fromEntries(f.flatMap((x, i) => (i % 2 ? [] : [[x, f[i + 1]]]))); },
  smembers: async (k) => await db.raw("SMEMBERS", k) as string[],
  scard: async (k) => Number(await db.raw("SCARD", k)),
  scan: async (c, o) => await db.raw("SCAN", c, "MATCH", o.match, "COUNT", o.count) as [string, string[]],
  eval: (s, k, a) => db.raw("EVAL", s, k.length, ...k, ...a),
};
let onChain: Record<string, Array<{ to: string; units: bigint }>> = {}, status = 2;
const chain: Chain = { finalTransfers: async (h) => onChain[h] ?? null, escrowStatus: async () => status, nextNonce: async () => 41 };
let said: string[] = [];
const go = (line: string, typed = "") => run(line.split(" ").filter(Boolean), store, chain, (s) => said.push(s), async (q) => { said.push(q); return typed; });
const dump = async () => JSON.stringify(await Promise.all((await db.raw("KEYS", "*") as string[]).sort().map(async (k) => [k, await db.raw("DUMP", k)])));
const value = async (k: string) => JSON.parse(String(await db.raw("GET", k)));

beforeAll(async () => { if (HAS_REDIS) db = await startRedis(); });
afterAll(async () => { if (HAS_REDIS) await db.stop(); });
beforeEach(async () => {
  if (!HAS_REDIS) return;
  await db.raw("FLUSHALL"); onChain = {}; status = 2; said = [];
  await db.raw("SET", "settle:7", JSON.stringify({ released: true, forwarded: false, forwardTx: "needs-person", lastForwardTx: null }));
  await db.raw("SADD", "settle:needs-person", "7", "bond:t1");
  await db.raw("HSET", "payouts:waiting", "escrow:8", "{}");
});

describe.skipIf(!HAS_REDIS)("the operator script", () => {
  const all = ["", "close-all", "open-helpers", `open-campaign ${CAMPAIGN} dpl_abc`, `first-nonce ${HELPER}`, `paid 7 ${HASH}`, `not-paid 7 ${HELPER}`, "checked bond:t1"];
  it("changes nothing without --apply, or when the typed line is wrong", async () => {
    onChain[HASH] = [{ to: HELPER, units: BigInt(2_000_000) }];
    const before = await dump();
    for (const line of all) { await go(line); expect(await dump()).toBe(before); }
    for (const line of all.slice(1)) { expect(await go(`${line} --apply`, "yes")).toBe(1); expect(await dump()).toBe(before); }
    expect(said.filter((s) => s.startsWith("Type ")).length).toBe(all.length - 1); // one confirmation line each
  });
  it("opens and stops both switches", async () => {
    await go("open-helpers --apply", "OPEN 1 WAITING");
    await go(`open-campaign ${CAMPAIGN} dpl_abc --apply`, `OPEN ${CAMPAIGN}`);
    expect([await value("payouts:server"), await value(`unlock:${CAMPAIGN}:writer`)]).toEqual([{ open: true }, { open: true, build: "dpl_abc" }]);
    await go("close-all --apply", "STOP PAYOUTS");
    expect([(await value("payouts:server")).open, (await value(`unlock:${CAMPAIGN}:writer`)).open]).toEqual([false, false]);
  });
  it("closes a held payment as paid only when the chain shows it", async () => {
    expect(await go(`paid 7 ${HASH} --apply`, "PAID 7")).toBe(1);
    onChain[HASH] = [{ to: HELPER, units: BigInt(2_000_000) }];
    expect(await go(`paid 7 ${HASH} --apply`, "PAID 7")).toBe(0);
    expect((await value("settle:7")).forwardTx).toBe(HASH);
    expect(await store.smembers("settle:needs-person")).toEqual(["bond:t1"]);
  });
  it("refuses not-paid when a payment is on chain, a signed one is saved, a run holds it, or the escrow is not released", async () => {
    const tryIt = () => go(`not-paid 7 ${HELPER} --apply`, "NOT PAID 7");
    const set = (row: object) => db.raw("SET", "settle:7", JSON.stringify({ released: true, forwarded: false, ...row }));
    onChain[HASH] = [{ to: HELPER, units: BigInt(1) }];
    await set({ forwardTx: "needs-person", lastForwardTx: HASH }); expect(await tryIt()).toBe(1);
    await set({ forwardTx: "0x" + "1".repeat(64), forwardBytes: "0x11", forwardRecipient: HELPER }); expect(await tryIt()).toBe(1);
    await set({ forwardTx: "needs-person" });
    await db.raw("SET", "settle:lock:7", "1"); expect(await tryIt()).toBe(1);
    await db.raw("DEL", "settle:lock:7");
    status = 4; expect(await tryIt()).toBe(1);
    status = 2; expect(await tryIt()).toBe(0);
    expect(await value("settle:7")).toEqual({ released: true, forwarded: false, forwardTx: null, forwardRecipient: HELPER });
  });
  it("saves the first transaction number once and never resets it", async () => {
    await go(`first-nonce ${HELPER} --apply`, "SAVE 41");
    expect(await value(`unlock:relayer:480:${HELPER}`)).toEqual({ next: 41 });
    expect(await go(`first-nonce ${HELPER} --apply`, "SAVE 41")).toBe(1);
  });
  it("writes nothing if the record changed while the person was reading", async () => {
    const code = await run(["open-helpers", "--apply"], store, chain, (s) => said.push(s), async () => { await db.raw("SET", "payouts:server", '{"open":false}'); return "OPEN 1 WAITING"; });
    expect([code, (await value("payouts:server")).open]).toEqual([1, false]);
  });
});
