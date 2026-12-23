// The operator script against a throwaway Redis and a fake chain. No network.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encodeFunctionData, erc20Abi, keccak256, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { HAS_REDIS, startRedis } from "./helpers/throwaway-redis";
import { run, type Chain, type Sent, type Store } from "../../scripts/payout-ops";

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
const signer = privateKeyToAccount(("0x" + "12".repeat(32)) as Hex), SERVER = signer.address.toLowerCase(), ESCROW = "0x" + "78".repeat(20), USDC = "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1", REWARD = BigInt(2_000_000);
const AGAIN = "NO OTHER WALLET PAID, PAY 2 USDC TO 3434";
let onChain: Record<string, Array<{ from: string; to: string; units: bigint }>> = {}, status = 2, sent: Sent[] = [], counts = { final: 1, latest: 1, pending: 1 }, down = false, live: string | null = "501160a0000", funded = true;
const chain: Chain = {
  finalTransfers: async (h) => onChain[h] ?? null,
  escrow: async () => ({ address: ESCROW, status, claimant: SERVER, bounty: REWARD, payout: REWARD }),
  pots: async () => ({ amount: REWARD, payout: BigInt(1_950_000), funded }),
  history: async () => { if (down) throw new Error("explorer down"); return { sent, ...counts }; },
  nextNonce: async () => 41,
  liveRevision: async () => live,
  build: async (c) => (/^(501160a|8158fe1)/.test(c) ? "lock" : c.startsWith("abcdef1") ? "pause" : c.startsWith("c56b9c2") ? "old" : null),
};
const hashOf = (n: number) => "0x" + String(n).padStart(64, "0");
const pays = (nonce: number, to = HELPER, units = REWARD, ok = true): Sent => ({ nonce, hash: hashOf(nonce), ok, to: USDC, input: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to as Hex, units] }) });
const release = (nonce: number, id = 7): Sent => ({ nonce, hash: hashOf(nonce), ok: true, to: ESCROW, input: encodeFunctionData({ abi: parseAbi(["function releasePayment(uint256 id)"]), args: [BigInt(id)] }) });
const history = (...list: Sent[]) => { sent = list; counts = { final: list.length, latest: list.length, pending: list.length }; };
let said: string[] = [];
/** Types each given line once, in order. */
const go = (line: string, ...typed: string[]) => run(line.split(" ").filter(Boolean), store, chain, (s) => said.push(s), async (q) => { said.push(q); return typed.shift() ?? ""; });
const dump = async () => JSON.stringify(await Promise.all((await db.raw("KEYS", "*") as string[]).sort().map(async (k) => [k, await db.raw("DUMP", k)])));
const value = async (k: string) => JSON.parse(String(await db.raw("GET", k)));

beforeAll(async () => { if (HAS_REDIS) db = await startRedis(); });
afterAll(async () => { if (HAS_REDIS) await db.stop(); });
beforeEach(async () => {
  if (!HAS_REDIS) return;
  await db.raw("FLUSHALL"); onChain = {}; status = 2; said = []; down = false; live = "501160a0000"; funded = true; history(release(0));
  await db.raw("SET", "settle:7", JSON.stringify({ released: true, forwarded: false, forwardTx: "needs-person", lastForwardTx: null }));
  await db.raw("SET", "task:t7", JSON.stringify({ id: "t7", description: "fixture", claimant: HELPER, bountyUsdc: 2, onChainId: 7, pendingRelease: true }));
  await db.raw("SADD", "task_ids", "t7");
  await db.raw("SADD", "settle:needs-person", "7", "bond:t1");
  await db.raw("HSET", "payouts:waiting", "escrow:8", "{}");
  await db.raw("SET", "task:t8", JSON.stringify({ id: "t8", description: "Water the plants", claimant: HELPER, bountyUsdc: 3, onChainId: 8, pendingRelease: true }));
  await db.raw("SADD", "task_ids", "t8");
});

describe.skipIf(!HAS_REDIS)("the operator script", () => {
  const all = ["", "close-all", "open-one escrow:8", "open-helpers", `open-campaign ${CAMPAIGN} dpl_abc`, `first-nonce ${HELPER}`, `paid 7 ${HASH}`, `not-paid 7 ${HELPER}`, "checked bond:t1", "prepare-undo 501160a dpl_old"];
  it("changes nothing without --apply, or when the typed line is wrong", async () => {
    onChain[HASH] = [{ from: SERVER, to: HELPER, units: REWARD }];
    const before = await dump();
    for (const line of all) { await go(line); expect(await dump()).toBe(before); }
    for (const line of all.slice(1)) { expect(await go(`${line} --apply`, "yes")).toBe(1); expect(await dump()).toBe(before); }
    expect(said.filter((s) => s.startsWith("Type ")).length).toBe(all.length - 1); // a wrong first line asks nothing more
  });
  it("opens and stops both switches", async () => {
    await go("open-helpers --apply", "OPEN 1 PAYMENTS");
    await go(`open-campaign ${CAMPAIGN} dpl_abc --apply`, `OPEN ${CAMPAIGN}`);
    expect([await value("payouts:server"), await value(`unlock:${CAMPAIGN}:writer`)]).toEqual([{ open: true }, { open: true, build: "dpl_abc" }]);
    await go("close-all --apply", "STOP PAYOUTS");
    expect([(await value("payouts:server")).open, (await value(`unlock:${CAMPAIGN}:writer`)).open]).toEqual([false, false]);
  });
  it("closes a held payment as paid only when the chain shows it", async () => {
    expect(await go(`paid 7 ${HASH} --apply`, "PAID 7")).toBe(1);
    onChain[HASH] = [{ from: SERVER, to: HELPER, units: REWARD }];
    expect(await go(`paid 7 ${HASH} --apply`, "PAID 7")).toBe(0);
    expect((await value("settle:7")).forwardTx).toBe(HASH);
    expect(await store.smembers("settle:needs-person")).toEqual(["bond:t1"]);
  });
  it("closes as paid only this favour's own payment: right helper, right amount, not used before", async () => {
    const tryIt = () => go(`paid 7 ${HASH} --apply`, "PAID 7"), before = await dump();
    const good = { from: SERVER, to: HELPER, units: REWARD };
    for (const wrong of [{ ...good, to: "0x" + "99".repeat(20) }, { ...good, units: BigInt(1) }, { ...good, units: BigInt(9_000_000) }]) {
      onChain[HASH] = [wrong];
      expect([await tryIt(), await dump()]).toEqual([1, before]);
    }
    onChain[HASH] = [good];
    for (const [key, row] of [["settle:9", { released: true, forwarded: true, forwardTx: HASH }], [`unlock:${CAMPAIGN}:state:${HELPER}`, { reserved: true, paid: true, payTx: HASH }]] as const) {
      await db.raw("SET", key, JSON.stringify(row));
      expect(await tryIt()).toBe(1);
      await db.raw("DEL", key);
    }
    expect(await tryIt()).toBe(0);
  });

  const row = (more: object) => db.raw("SET", "settle:7", JSON.stringify({ released: true, forwarded: false, forwardTx: "needs-person", ...more }));
  const notPaid = (...typed: string[]) => go(`not-paid 7 ${HELPER} --apply`, ...typed);
  const holds = async () => { const before = await dump(); const code = await notPaid("NOT PAID 7", AGAIN); return [code, await dump() === before]; };

  it("not-paid refuses unless the whole history of the server wallet proves it", async () => {
    const cases: Array<[string, string, () => unknown]> = [
      ["the payment is in the history and nobody saved its number", "no record explains it", () => history(release(0), pays(1))],
      ["the same, for another amount", "no record explains it", () => history(release(0), pays(1, HELPER, BigInt(1)))],
      ["a transaction number is missing", "not complete", () => { history(release(0), pays(2, SERVER)); counts = { final: 3, latest: 3, pending: 3 }; }],
      ["one number is shown twice and one is missing", "not complete", () => { history(release(0), { ...release(0), hash: hashOf(5) }); }],
      ["a transaction is still on its way", "not final yet", () => { counts = { final: 1, latest: 1, pending: 2 }; }],
      ["a transaction is not final", "not final yet", () => { counts = { final: 1, latest: 2, pending: 2 }; }],
      ["this wallet did not release the escrow", "did not release", () => history(release(0, 8))],
      ["the escrow is not released", "does not show as released", () => { status = 4; }],
      ["a saved payment number is unknown to the chain", "does not know a saved payment", () => row({ lastForwardTx: HASH })],
      ["a saved payment did land", "Use paid instead", () => { history(release(0), pays(1)); return row({ lastForwardTx: hashOf(1) }); }],
      ["a signed transfer is saved and its bytes are broken", "does not know a saved payment", () => row({ forwardTx: HASH, forwardBytes: "0x11", forwardRecipient: HELPER })],
      ["a run holds the favour", "holds this favour now", () => db.raw("SET", "settle:lock:7", "1")],
      ["the favour does not wait for a payment", "does not wait for a payment", () => db.raw("SET", "task:t7", JSON.stringify({ id: "t7", claimant: HELPER, onChainId: 7, pendingRelease: false }))],
      ["another person is the helper", "not the helper", () => db.raw("SET", "task:t7", JSON.stringify({ id: "t7", claimant: SERVER, onChainId: 7, pendingRelease: true }))],
    ];
    for (const [name, why, make] of cases) {
      status = 2; history(release(0)); await db.raw("DEL", "settle:lock:7"); await row({});
      await db.raw("SET", "task:t7", JSON.stringify({ id: "t7", claimant: HELPER, onChainId: 7, pendingRelease: true }));
      await make();
      said = [];
      expect([name, ...await holds()]).toEqual([name, 1, true]);
      expect([name, said.join(" ")]).toEqual([name, expect.stringContaining(why)]);
    }
  });
  it("not-paid stops, and does not say not paid, when the chain cannot be read", async () => {
    down = true;
    const before = await dump();
    await expect(notPaid("NOT PAID 7", AGAIN)).rejects.toThrow();
    expect(await dump()).toBe(before);
  });
  it("not-paid needs two different typed lines, and the second names the money and the person", async () => {
    const before = await dump();
    for (const typed of [["NOT PAID 7"], ["NOT PAID 7", "NOT PAID 7"], [AGAIN, AGAIN], ["NOT PAID 7", "NO OTHER WALLET PAID, PAY 2 USDC TO 9999"], ["NOT PAID 7", "PAY 2 USDC TO 3434"]]) {
      expect([typed, await notPaid(...typed), await dump()]).toEqual([typed, 1, before]);
    }
    expect(await notPaid("NOT PAID 7", AGAIN)).toBe(0);
    expect(await value("settle:7")).toEqual({ released: true, forwarded: false, forwardTx: null, forwardRecipient: HELPER });
  });
  it("not-paid passes a failed payment, a payment another record explains, and a saved one whose number was used by another", async () => {
    history(release(0), pays(1, HELPER, REWARD, false), pays(2));
    await row({ lastForwardTx: hashOf(1) });
    await db.raw("SET", "settle:9", JSON.stringify({ released: true, forwarded: true, forwardTx: hashOf(2) }));
    expect(await notPaid("NOT PAID 7", AGAIN)).toBe(0);

    const transfer = { chainId: 480, nonce: 1, gas: BigInt(1), maxFeePerGas: BigInt(1), to: USDC as Hex, type: "eip1559" } as const;
    const save = async (by: typeof signer) => { const bytes = await by.signTransaction(transfer); await row({ forwardTx: keccak256(bytes), forwardBytes: bytes, forwardRecipient: HELPER }); };
    await save(signer);
    history(release(0)); // number 1 is still free, so the saved transfer can land
    expect((await holds())[0]).toBe(1);
    history(release(0), pays(1, SERVER));
    await save(privateKeyToAccount(("0x" + "13".repeat(32)) as Hex)); // another wallet signed it: this history says nothing about it
    expect((await holds())[0]).toBe(1);
    await save(signer);
    expect(await notPaid("NOT PAID 7", AGAIN)).toBe(0);
  });
  it("paid by hand is refused while our own saved transfer can still land", async () => {
    const tryIt = () => go(`paid 7 ${HASH} --apply`, "PAID 7");
    onChain[HASH] = [{ from: SERVER, to: HELPER, units: REWARD }];
    const transfer = { chainId: 480, nonce: 1, gas: BigInt(1), maxFeePerGas: BigInt(1), to: USDC as Hex, type: "eip1559" } as const;
    const save = async (by: typeof signer) => { const bytes = await by.signTransaction(transfer); await row({ forwardTx: keccak256(bytes), forwardBytes: bytes, forwardRecipient: HELPER }); };
    await save(signer); // number 1 is free
    expect(await tryIt()).toBe(1);
    history(release(0), pays(1, SERVER));
    await save(privateKeyToAccount(("0x" + "13".repeat(32)) as Hex));
    expect(await tryIt()).toBe(1);
    await save(signer);
    expect(await tryIt()).toBe(0);

    await row({ forwardTx: hashOf(77) }); // an old number and nothing else: the person reads the risk
    said = [];
    expect([await tryIt(), said.join(" ").includes("could still land")]).toEqual([0, true]);
  });
  it("does not say that nothing changed when the store sends the write twice", async () => {
    let first = true;
    const twice: Store = { ...store, eval: async (s, k, a) => { const x = await store.eval(s, k, a); if (k.length === 3 && first) { first = false; return store.eval(s, k, a); } return x; } };
    const code = await run(["open-helpers", "--apply"], twice, chain, (s) => said.push(s), async () => "OPEN 1 PAYMENTS");
    expect([code, first, (await value("payouts:server")).open]).toEqual([0, false, true]);
  });
  it("prepare-undo closes payouts, holds every old favour, and only then names the rollback", async () => {
    await db.raw("SET", "payouts:server", '{"open":true}');
    await db.raw("SET", "settle:9", JSON.stringify({ released: true, forwarded: false, forwardTx: null }));
    expect(await go("prepare-undo c56b9c2 dpl_old --apply", "PREPARE UNDO")).toBe(1); // that build can pay twice
    expect((await value("payouts:server")).open).toBe(true);

    await db.raw("SET", "settle:lock:9", "1"); // a run is busy: its own end would remove a replaced lock
    said = [];
    expect(await go("prepare-undo 501160a dpl_old --apply", "PREPARE UNDO")).toBe(1);
    expect([(await value("payouts:server")).open, await db.raw("GET", "settle:lock:9"), said.join(" ").includes("DO NOT UNDO"), said.join(" ").includes("vercel")]).toEqual([false, "1", true, false]);

    await db.raw("DEL", "settle:lock:9");
    said = [];
    expect(await go("prepare-undo 501160a dpl_old --apply", "PREPARE UNDO")).toBe(0);
    for (const id of [7, 8, 9]) expect([await db.raw("GET", `settle:lock:${id}`), await db.raw("TTL", `settle:lock:${id}`)]).toEqual(["undo-hold", -1]);
    expect(said.join(" ")).toContain("vercel rollback dpl_old"); // the exact one, never "the one before"
    expect((await value(`unlock:${CAMPAIGN}:writer`)).open).toBe(false);
  });
  it("keeps an undo hold visible, and lifts it only on the fixed build", async () => {
    await go("prepare-undo 501160a dpl_old --apply", "PREPARE UNDO");
    said = []; await go("");
    expect(said.join(" ")).toContain("UNDO HOLD ON: 2");
    expect(await go("open-helpers --apply", "OPEN 1 PAYMENTS")).toBe(1);
    history(release(0));
    said = []; expect(await go(`not-paid 7 ${HELPER} --apply`, "NOT PAID 7", AGAIN)).toBe(1);
    expect(said.join(" ")).toContain("undo hold");
    const lift = (build: string) => go(`end-undo ${build} --apply`, `END UNDO ON ${build.slice(0, 7)}`);
    for (const [now, build] of [["501160a0000", "501160a"], ["501160a0000", "abcdef1"], [null, "abcdef1"], ["c56b9c20000", "abcdef1"]] as const) {
      live = now;
      expect([now, await lift(build), await db.raw("GET", "settle:lock:7")]).toEqual([now, 1, "undo-hold"]);
    }
    live = "abcdef1999";
    await db.raw("SET", "settle:lock:8", "1"); // a run's own lock is not ours to remove
    expect(await lift("abcdef1")).toBe(0);
    expect([await db.raw("GET", "settle:lock:7"), await db.raw("GET", "settle:lock:8"), (await value("payouts:server")).open]).toEqual([null, "1", false]);
  });
  it("prepare-undo wants a build it can judge and the exact deployment", async () => {
    const before = await dump();
    for (const line of ["prepare-undo", "prepare-undo 501160a", "prepare-undo 501160a https://x.vercel.app", "prepare-undo 1234567 dpl_old", "prepare-undo HEAD dpl_old"]) {
      expect([line, await go(`${line} --apply`, "PREPARE UNDO"), await dump()]).toEqual([line, 1, before]);
    }
  });

  it("prepare-undo refuses a store without favours: a hold there protects nothing", async () => {
    await db.raw("FLUSHALL");
    const before = await dump();
    expect([await go("prepare-undo 501160a dpl_old --apply", "PREPARE UNDO"), await dump() === before, said.join(" ").includes("DO NOT UNDO"), said.join(" ").includes("rollback")]).toEqual([1, true, true, false]);
  });

  const favour = (id: string, more: object) => Promise.all([db.raw("SADD", "task_ids", id), db.raw("SET", `task:${id}`, JSON.stringify({ id, description: `Favour ${id}`, claimant: HELPER, bountyUsdc: 2, pendingRelease: true, onChainId: null, ...more }))]);
  it("shows one list: every payment that can go out, and every one that needs a person, with the reason", async () => {
    await favour("a10", { onChainId: 10 }); // approved, on no list at all: the old count left it out
    await favour("a11", { onChainId: 11 }); await db.raw("SET", "settle:11", JSON.stringify({ released: true, forwarded: false, forwardTx: null, forwardRecipient: HELPER })); // its sends failed
    await favour("a12", { onChainId: 12, pendingRelease: false }); await db.raw("HSET", "payouts:waiting", "escrow:12", "{}"); // the hourly job skips it
    await favour("a13", { onChainId: 13 }); await db.raw("SADD", "settle:needs-person", "13"); await db.raw("HSET", "settle:needs-person:why", "13", "another wallet holds the claim on chain");
    await favour("a14", { onChainId: 14, settlementTx: HASH }); // paid
    await favour("a15", {}); await db.raw("HSET", "payouts:waiting", "pots:a15", "{}", "don:3", '{"verified":true}');
    await go("");
    const text = said.join("\n"), [goes, person] = [text.slice(text.indexOf("Goes out"), text.indexOf("For a person")), text.slice(text.indexOf("For a person"))];
    const refs = (s: string) => [...s.matchAll(/^ {2}(\S+) {2}/gm)].map((m) => m[1]);
    expect([goes.split("\n")[0], refs(goes)]).toEqual(["Goes out when payouts open: up to 5", ["escrow:8", "escrow:10", "escrow:11", "don:3", "pots:a15"]]);
    expect([person.split("\n")[0], refs(person)]).toEqual(["For a person to check: 4", ["escrow:7", "escrow:12", "escrow:13", "bond:t1"]]);
    expect(goes).toContain('escrow:8  "Water the plants", 3 USDC, helper 0x3434...3434: approved and not paid yet');
    expect(person).toContain("another wallet holds the claim on chain");
    expect(person).toContain("so the hourly job skips it");

    expect(await go("open-helpers --apply", "OPEN 1 PAYMENTS")).toBe(1);
    expect(await go("open-helpers --apply", "OPEN 5 PAYMENTS")).toBe(0);
  });
  it("counts a payment that two favours share, and shows it to a person too", async () => {
    // The hourly job asks for both favours, and the escrow pays once.
    for (const first of [{ onChainId: 8 }, { onChainId: 8, settlementTx: HASH }, { onChainId: 8, pendingRelease: false }]) {
      await favour("a0", first); said = []; await go("");
      const text = said.join("\n"), person = text.slice(text.indexOf("For a person"));
      expect([text.includes("Goes out when payouts open: up to 1\n  escrow:8"), person.includes("escrow:8"), person.includes("2 favours have this escrow")]).toEqual([true, true, true]);
      const before = await dump(); said = []; // nobody can say here which helper would be paid
      expect([await go("open-helpers --apply", "OPEN 1 PAYMENTS"), await go("open-one escrow:8 --apply", "OPEN ONLY escrow:8"), await dump() === before, said.filter((x) => x.includes("An agent must solve that first")).length]).toEqual([1, 1, true, 2]);
    }
  });
  it("open-one shows the favour, the person, the address and the amount of the record it opens", async () => {
    await db.raw("SET", `verified:${HELPER}`, JSON.stringify({ nullifier: "0xperson", verificationLevel: "orb" }));
    said = []; await go("open-one escrow:8");
    const text = said.join("\n");
    expect([text.includes('"Water the plants" (t8)'), text.includes(HELPER), /World ID person: mark [0-9a-f]{8}/.test(text), text.includes("0xperson"), text.includes("Amount: 2 USDC")]).toEqual([true, true, true, false, true]);
    await db.raw("SET", `verified:${HELPER}`, JSON.stringify({ nullifier: HELPER.toUpperCase().replace("0X", "0x") }));
    said = []; await go("open-one escrow:8");
    expect(said.join("\n")).toContain("none on record"); // a wallet that stands for itself is no person

    await favour("a15", {}); await db.raw("HSET", "payouts:waiting", "pots:a15", "{}", "don:3", '{"verified":true}'); await favour("a16", { donOnChainId: 3 });
    expect(await go("open-one don:3 --apply", "OPEN ONLY don:3")).toBe(1);
    funded = false; expect(await go("open-one pots:a15 --apply", "OPEN ONLY pots:a15")).toBe(1);
    funded = true; said = []; expect(await go("open-one pots:a15 --apply", "OPEN ONLY pots:a15")).toBe(0);
    expect([said.join("\n").includes("Amount: 1.95 USDC"), (await value("payouts:server")).units]).toEqual([true, "2000000"]);
  });
  it("open-one opens nothing when the record changes while the person reads, and says so when it changes later", async () => {
    const change = () => favour("t8", { onChainId: 8, claimant: SERVER });
    expect(await run(["open-one", "escrow:8", "--apply"], store, chain, (s) => said.push(s), async () => { await change(); return "OPEN ONLY escrow:8"; })).toBe(1);
    expect(await db.raw("GET", "payouts:server")).toBeNull();
    expect(await go("open-one escrow:8 --apply", "OPEN ONLY escrow:8")).toBe(0);
    said = []; await go(""); expect(said.join(" ")).not.toContain("record changed");
    await favour("t8", { onChainId: 8 });
    said = []; await go(""); expect(said.join(" ")).toContain("record changed");
  });
  it("opens for one favour, and for all only when that one is paid", async () => {
    await favour("a10", { onChainId: 10 });
    for (const ref of ["escrow:7", "escrow:99", "bond:t1", "8"]) expect([ref, await go(`open-one ${ref} --apply`, `OPEN ONLY ${ref}`)]).toEqual([ref, 1]);
    expect(await go("open-one escrow:8 --apply", "OPEN ONLY escrow:8")).toBe(0);
    expect(await value("payouts:server")).toMatchObject({ open: false, only: "escrow:8", task: "t8", to: HELPER, units: "2000000" }); // an older build reads this as closed
    expect(said.join(" ")).toContain("OPEN FOR ONE: escrow:8");
    expect(await go("open-helpers --apply", "OPEN 2 PAYMENTS")).toBe(1);
    await favour("t8", { onChainId: 8, pendingRelease: false, settlementTx: HASH });
    expect(await go("open-helpers --apply", "OPEN 1 PAYMENTS")).toBe(0);
    await go("close-all --apply", "STOP PAYOUTS");
    expect(await value("payouts:server")).toEqual({ open: false });
  });
  it("opens nothing when a new payment joined the list while the person was reading", async () => {
    for (const [cmd, line] of [["open-helpers", "OPEN 1 PAYMENTS"], ["open-one escrow:8", "OPEN ONLY escrow:8"]]) {
      await db.raw("SREM", "task_ids", "a10");
      const code = await run([...cmd.split(" "), "--apply"], store, chain, (s) => said.push(s), async () => { await favour("a10", { onChainId: 10 }); return line; });
      expect([cmd, code, await db.raw("GET", "payouts:server")]).toEqual([cmd, 1, null]);
    }
  });
  it("saves the first transaction number once and never resets it", async () => {
    await go(`first-nonce ${HELPER} --apply`, "SAVE 41");
    expect(await value(`unlock:relayer:480:${HELPER}`)).toEqual({ next: 41 });
    expect(await go(`first-nonce ${HELPER} --apply`, "SAVE 41")).toBe(1);
  });
  it("writes nothing if the record changed while the person was reading", async () => {
    const code = await run(["open-helpers", "--apply"], store, chain, (s) => said.push(s), async () => { await db.raw("SET", "payouts:server", '{"open":false}'); return "OPEN 1 PAYMENTS"; });
    expect([code, (await value("payouts:server")).open]).toEqual([1, false]);
  });
});
