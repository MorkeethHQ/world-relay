// Every transfer the SERVER signs with a plain key has no contract behind it to
// refuse a second one. These tests replay a lost reply, a crash at each step and
// many workers at once against a fake chain and a throwaway Redis. No network.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeFunctionData, keccak256, parseAbi, toHex, hexToString } from "viem";
import { HAS_REDIS, startRedis } from "./helpers/throwaway-redis";

const KEY = "0x" + "12".repeat(32);
const RECIPIENT = "0x" + "34".repeat(20);
const ID = 7;
const ROW = `settle:${ID}`;
const TASK = "task-1";
const HOLD = "needs-person";

const world = vi.hoisted(() => ({ redis: null as unknown, chain: null as unknown }));
vi.mock("viem", async (original) => ({
  ...await original<typeof import("viem")>(),
  createWalletClient: () => world.chain,
  createPublicClient: () => world.chain,
}));
vi.mock("@/lib/redis", () => ({ getRedis: () => world.redis }));
vi.mock("@upstash/redis", () => ({ Redis: class { constructor() { return world.redis as object; } } }));
vi.mock("dotenv", () => ({ config: () => ({}) }));
if (!HAS_REDIS) console.warn("SKIPPED: redis-server is not installed, so the server payout suite did not run.");

let db: Awaited<ReturnType<typeof startRedis>>;

// ---------- crash injection: once a process dies, nothing it does afterwards lands ----------
let step = 0;
let crashAt: { step: number; phase: "before" | "after" } | null = null;
let dead = false;
let closeAt: ((step: number) => Promise<void>) | null = null;
async function io<T>(run: () => Promise<T> | T): Promise<T> {
  if (dead) throw new Error("process is dead");
  const mine = ++step;
  await closeAt?.(mine);
  const die = (phase: "before" | "after") => {
    if (crashAt?.step === mine && crashAt.phase === phase) { dead = true; throw new Error(`crash ${phase} step ${mine}`); }
  };
  die("before");
  const out = await run();
  die("after");
  return out;
}

const redis = {
  get: (k: string) => io(() => db.raw("GET", k)),
  set: (k: string, v: unknown, o: { nx?: boolean; px?: number } = {}) => io(() =>
    db.raw("SET", k, typeof v === "string" ? v : JSON.stringify(v), ...(o.nx ? ["NX"] : []), ...(o.px ? ["PX", o.px] : []))),
  del: (k: string) => io(() => db.raw("DEL", k)),
  sadd: (k: string, v: string) => io(() => db.raw("SADD", k, v)),
  srem: (k: string, v: string) => io(() => db.raw("SREM", k, v)),
  hsetnx: (k: string, f: string, v: string) => io(() => db.raw("HSETNX", k, f, v)),
  hset: (k: string, o: Record<string, string>) => io(() => db.raw("HSET", k, ...Object.entries(o).flat())),
  hdel: (k: string, f: string) => io(() => db.raw("HDEL", k, f)),
  hget: (k: string, f: string) => io(() => db.raw("HGET", k, f)),
  hexists: (k: string, f: string) => io(() => db.raw("HEXISTS", k, f)),
  hgetall: (k: string) => io(async () => {
    const flat = await db.raw("HGETALL", k) as string[];
    return Object.fromEntries(flat.flatMap((f, i) => (i % 2 ? [] : [[f, flat[i + 1]]])));
  }),
  smembers: (k: string) => io(() => db.raw("SMEMBERS", k)),
  eval: (s: string, keys: string[], args: Array<string | number>) => io(() => db.raw("EVAL", s, keys.length, ...keys, ...args)),
};

// ---------- fake chain ----------
const ABI = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function releasePayment(uint256 id)",
  "function claimTask(uint256 id)",
  "function refund(uint256 id)",
  "function resolve(uint256 id, bool verified)",
  "function assertTruth(bytes, address, address, address, uint64, address, uint256, bytes32, bytes32)",
]);
type Req = { nonce: number; fn: string; to?: string };
type Tx = { hash: string; fn: string; to?: string; ok: boolean; block: number };
let txs: Tx[] = [], nonce = 0, height = 100, finalized = 0, escrowStatus = 1, betStatus = 1, relayer = "";
let deadline = BigInt(4_000_000_000), holder: string | null = null, feeRate = 0;
let revertTransfers = 0, loseReply = false;
const asReq = (data: `0x${string}`, n: number): Req => {
  const { functionName, args } = decodeFunctionData({ abi: ABI, data });
  return { nonce: n, fn: functionName, to: functionName === "transfer" ? String(args![0]).toLowerCase() : undefined };
};
const blockHash = (n: number) => toHex(n, { size: 32 });
const receiptOf = (hash: string) => {
  const t = txs.find((x) => x.hash === hash);
  if (!t) throw new Error("receipt not found");
  return { transactionHash: t.hash, status: t.ok ? "success" : "reverted", blockNumber: BigInt(t.block), blockHash: blockHash(t.block), logs: [] };
};
function mine(bytes: `0x${string}`): string {
  const hash = keccak256(bytes);
  if (txs.some((t) => t.hash === hash)) throw new Error("already known");
  const req = JSON.parse(hexToString(bytes)) as Req;
  if (req.nonce !== nonce) throw new Error("nonce too low");
  nonce++; height++;
  let ok = true;
  if (req.fn === "releasePayment") { ok = escrowStatus === 1; if (ok) escrowStatus = 2; }
  if (req.fn === "refund") { ok = escrowStatus < 2; if (ok) escrowStatus = 3; }
  if (req.fn === "resolve") { ok = betStatus === 1; if (ok) betStatus = 2; }
  if (req.fn === "claimTask") { ok = escrowStatus === 0; if (ok) escrowStatus = 1; }
  if (req.fn === "transfer" && revertTransfers > 0) { ok = false; revertTransfers--; }
  txs.push({ hash, fn: req.fn, to: req.to, ok, block: height });
  if (loseReply) { loseReply = false; throw new Error("reply lost after the network took it"); }
  return hash;
}
const chain = {
  readContract: ({ functionName }: { functionName: string }) => io(() =>
    functionName === "getTask" ? { status: escrowStatus, claimant: holder ?? relayer, bounty: BigInt(2_000_000), deadline }
      : functionName === "tasks" ? ["", "", "", BigInt(0), BigInt(0), BigInt(0), betStatus]
      : functionName === "balanceOf" ? BigInt(1_000_000_000) : functionName === "feeRate" ? BigInt(feeRate) : BigInt(0)),
  prepareTransactionRequest: ({ data }: { data: `0x${string}` }) => io(() => asReq(data, nonce)),
  signTransaction: async (r: Req) => toHex(JSON.stringify(r)),
  sendRawTransaction: ({ serializedTransaction }: { serializedTransaction: `0x${string}` }) => io(() => mine(serializedTransaction)),
  writeContract: ({ functionName, args }: { functionName: string; args: unknown[] }) => io(() => mine(toHex(JSON.stringify(
    { nonce, fn: functionName, to: functionName === "transfer" ? String(args[0]).toLowerCase() : undefined })))),
  waitForTransactionReceipt: ({ hash }: { hash: string }) => io(() => receiptOf(hash)),
  getTransactionReceipt: ({ hash }: { hash: string }) => io(() => receiptOf(hash)),
  getTransactionCount: () => io(() => nonce),
  getBlock: (a: { blockTag?: string; blockNumber?: bigint }) => io(() => {
    const n = a.blockNumber !== undefined ? Number(a.blockNumber) : finalized;
    return { number: BigInt(n), hash: blockHash(n) };
  }),
};

const paid = () => txs.filter((t) => t.fn === "transfer" && t.ok && t.to === RECIPIENT).length;
const row = async (k = ROW) => JSON.parse(String(await db.raw("GET", k) ?? "null"));
const current = () => import("@/lib/escrow");
const old = () => import("./fixtures/old-escrow-c56b9c2");
/** The live release before this work. It respects the run lock and does not know the pause. */
const undone = () => import("./fixtures/old-escrow-501160a");
/** The dead process is gone and its 2 minute lock has run out. */
const open = () => db.raw("SET", "payouts:server", '{"open":true}');
const close = () => db.raw("SET", "payouts:server", '{"open":false}');
const wipe = async () => { await db.raw("FLUSHALL"); await open(); };
const restart = async () => { dead = false; crashAt = null; step = 0; await db.raw("DEL", `settle:lock:${ID}`); };

/** Runs the retired script once, the way a person would start it. Returns its exit code. */
async function direct(): Promise<number> {
  vi.resetModules();
  const argv = process.argv;
  process.argv = ["node", "settle-direct.ts", TASK, "--live"];
  let done = false, code = 0;
  const exit = vi.spyOn(process, "exit").mockImplementation(((c?: number) => { done = true; code = c ?? 0; }) as never);
  try {
    const before = step;
    await import("../../scripts/settle-direct");
    // main() is not awaited by the script. It is over when the chain and store go quiet.
    for (let quiet = 0, last = before; quiet < 5 && !done; ) {
      await new Promise((r) => setTimeout(r, 3));
      quiet = step === last ? quiet + 1 : 0;
      last = step;
    }
  } finally { process.argv = argv; exit.mockRestore(); }
  return code;
}

beforeAll(async () => {
  if (!HAS_REDIS) return;
  db = await startRedis();
  relayer = (await import("viem/accounts")).privateKeyToAccount(KEY as `0x${string}`).address;
});
afterAll(async () => { if (HAS_REDIS) await db.stop(); vi.unstubAllEnvs(); });
beforeEach(async () => {
  if (!HAS_REDIS) return;
  await wipe();
  world.redis = redis; world.chain = chain;
  txs = []; nonce = 0; height = 100; finalized = 1_000_000; escrowStatus = 1; betStatus = 1; deadline = BigInt(4_000_000_000); revertTransfers = 0; loseReply = false; feeRate = 0;
  step = 0; crashAt = null; dead = false;
  vi.stubEnv("XMTP_WALLET_KEY", KEY);
  vi.stubEnv("NEXT_PUBLIC_UMA_ORACLE_ADDRESS", "0x" + "56".repeat(20));
  await db.raw("SET", `task:${TASK}`, JSON.stringify({
    id: TASK, description: "x", claimant: RECIPIENT, bountyUsdc: 2, status: "completed", pendingRelease: true, onChainId: ID,
  }));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe.skipIf(!HAS_REDIS)("a row the old worker left behind", () => {
  it("R1 the old worker's transfer landed but its reply was lost: nobody pays again", async () => {
    await db.raw("SET", ROW, JSON.stringify({ released: true, forwarded: false, forwardTx: null }));
    loseReply = true;
    expect(await (await old()).releaseEscrow(ID, RECIPIENT)).toBeNull();
    expect(paid()).toBe(1);
    expect((await row()).forwardTx).toBeNull(); // the hash is lost: this is the cause
    await (await current()).releaseEscrow(ID, RECIPIENT);
    expect(paid()).toBe(1);
  });

  it("R2 a stop of the old worker at any step, then ten new workers: never two payments", async () => {
    let doubles = 0, crashes = 0;
    for (const phase of ["before", "after"] as const) for (let n = 1; n < 40; n++) {
      await wipe(); txs = []; nonce = 0; escrowStatus = 1; await restart();
      crashAt = { step: n, phase };
      await (await old()).releaseEscrow(ID, RECIPIENT).catch(() => null);
      if (!dead) break;
      crashes++;
      await restart();
      const { releaseEscrow } = await current();
      for (let i = 0; i < 3; i++) await Promise.all(Array.from({ length: 10 }, () => releaseEscrow(ID, RECIPIENT)));
      if (paid() > 1) doubles++;
    }
    expect(crashes).toBeGreaterThan(20);
    expect(doubles).toBe(0);
  });

  it("R3 the unknown payment is put on a list for a person, and older builds hold it too", async () => {
    await db.raw("SET", ROW, JSON.stringify({ released: true, forwarded: false, forwardTx: null }));
    expect(await (await current()).releaseEscrow(ID, RECIPIENT)).toBeNull();
    expect(await db.raw("SMEMBERS", "settle:needs-person")).toEqual([String(ID)]);
    expect((await row()).forwardTx).toBe(HOLD);
    await (await old()).releaseEscrow(ID, RECIPIENT);
    await (await current()).retryForward(ID, RECIPIENT);
    expect(paid()).toBe(0);
  });

  it("R4 an old row whose saved payment did land is still closed as paid", async () => {
    const hash = mine(toHex(JSON.stringify({ nonce: 0, fn: "transfer", to: RECIPIENT })));
    await db.raw("SET", ROW, JSON.stringify({ released: true, forwarded: false, forwardTx: hash }));
    expect(await (await current()).releaseEscrow(ID, RECIPIENT)).toBe(hash);
    expect((await row()).forwarded).toBe(true);
    expect(paid()).toBe(1);
  });
});

describe.skipIf(!HAS_REDIS)("what a person does with a held payout", () => {
  const hold = async () => {
    await db.raw("SET", ROW, JSON.stringify({ released: true, forwarded: false, forwardTx: null }));
    await (await current()).releaseEscrow(ID, RECIPIENT);
  };
  it("P1 the chain shows it was paid: save that hash, it closes and nothing is sent", async () => {
    const hash = mine(toHex(JSON.stringify({ nonce: 0, fn: "transfer", to: RECIPIENT })));
    await hold();
    await db.raw("SET", ROW, JSON.stringify({ ...await row(), forwardTx: hash }));
    expect(await (await current()).releaseEscrow(ID, RECIPIENT)).toBe(hash);
    expect([paid(), await db.raw("SCARD", "settle:needs-person")]).toEqual([1, 0]);
  });
  it("P2 the chain shows it was not paid: name the helper, it pays once", async () => {
    await hold();
    await db.raw("SET", ROW, JSON.stringify({ released: true, forwarded: false, forwardTx: null, forwardRecipient: RECIPIENT }));
    const { releaseEscrow } = await current();
    await Promise.all(Array.from({ length: 10 }, () => releaseEscrow(ID, RECIPIENT)));
    expect([paid(), await db.raw("SCARD", "settle:needs-person")]).toEqual([1, 0]);
  });
});

describe.skipIf(!HAS_REDIS)("the current worker", () => {
  it("C1 a failed transfer that is not final yet is not replaced", async () => {
    revertTransfers = 1;
    finalized = 0;
    const { releaseEscrow } = await current();
    expect(await releaseEscrow(ID, RECIPIENT)).toBeNull();
    await releaseEscrow(ID, RECIPIENT);
    // The network reorganises: the failed transfer is included again and succeeds.
    txs.find((t) => t.fn === "transfer")!.ok = true;
    await releaseEscrow(ID, RECIPIENT);
    expect(paid()).toBe(1);
  });

  it("C2 a final failure is replaced once and paid once", async () => {
    revertTransfers = 1;
    const { releaseEscrow } = await current();
    await releaseEscrow(ID, RECIPIENT);
    await Promise.all(Array.from({ length: 20 }, () => releaseEscrow(ID, RECIPIENT)));
    await releaseEscrow(ID, RECIPIENT);
    expect(paid()).toBe(1);
  });

  it("C3 a stop at each step, then ten workers at once: paid exactly once", async () => {
    const counts: number[] = [];
    const { releaseEscrow } = await current();
    for (const phase of ["before", "after"] as const) for (let n = 1; n < 60; n++) {
      await wipe(); txs = []; nonce = 0; escrowStatus = 0; await restart();
      crashAt = { step: n, phase };
      await releaseEscrow(ID, RECIPIENT).catch(() => null);
      if (!dead) break;
      await restart();
      for (let i = 0; i < 4; i++) await Promise.all(Array.from({ length: 10 }, () => releaseEscrow(ID, RECIPIENT)));
      counts.push(paid());
    }
    expect(counts.length).toBeGreaterThan(30);
    expect(new Set(counts)).toEqual(new Set([1]));
  });

  it("C4 fifty workers at once pay once", async () => {
    const { releaseEscrow } = await current();
    await Promise.all(Array.from({ length: 50 }, () => releaseEscrow(ID, RECIPIENT)));
    expect(paid()).toBe(1);
  });
});

describe.skipIf(!HAS_REDIS)("an undo to the release before this one", () => {
  const FIXED = "abcdef1", RELEASED = { released: true, forwarded: false, forwardTx: null };
  const states: Array<[string, () => Promise<unknown>]> = [
    ["the reward is still in the escrow", async () => {}],
    ["the reward is out and the transfer to the helper waits", () => db.raw("SET", ROW, JSON.stringify({ ...RELEASED, forwardRecipient: RECIPIENT }))],
    ["an old row with no saved payment waits for a person", () => db.raw("SET", ROW, JSON.stringify(RELEASED))],
  ];
  const ops = async (line: string, typed: string) => {
    const { run } = await import("../../scripts/payout-ops");
    const store = { ...redis, scard: (k: string) => db.raw("SCARD", k), scan: (c: string | number, o: { match: string; count: number }) => db.raw("SCAN", c, "MATCH", o.match, "COUNT", o.count) };
    return run(line.split(" "), store as never, { liveRevision: async () => FIXED, build: async (c: string) => (c === FIXED ? "pause" : "lock") } as never, () => {}, async () => typed);
  };
  const pause = async (make: () => Promise<unknown>) => {
    await wipe(); txs = []; nonce = 0; escrowStatus = 1; await close();
    await db.raw("SET", `task:${TASK}`, JSON.stringify({ id: TASK, claimant: RECIPIENT, bountyUsdc: 2, status: "completed", pendingRelease: true, onChainId: ID }));
    await db.raw("SADD", "task_ids", TASK);
    await make();
  };
  const oldRuns = async () => { const { releaseEscrow } = await undone(); for (let i = 0; i < 3; i++) await Promise.all(Array.from({ length: 5 }, () => releaseEscrow(ID, RECIPIENT))); };

  it("U0 a run that outlives its two minutes does not remove the hold of an undo", async () => {
    let said = 0;
    for (let n = 1; n < 60; n++) {
      await pause(async () => {}); await open(); await restart();
      let hit = false, code = 1;
      closeAt = async (s) => { if (s === n && !hit) { hit = true; await db.raw("DEL", `settle:lock:${ID}`); code = await ops("prepare-undo 501160a dpl_old --apply", "PREPARE UNDO"); } };
      try { await (await current()).releaseEscrow(ID, RECIPIENT).catch(() => null); } finally { closeAt = null; }
      if (!hit) break;
      if (code !== 0) continue;
      said++;
      expect([n, await db.raw("GET", `settle:lock:${ID}`)]).toEqual([n, "undo-hold"]);
    }
    expect(said).toBeGreaterThan(5);
  });
  it("U1 control: that build pays although payouts are closed", async () => {
    for (const [name, make] of states) { await pause(make); await oldRuns(); expect([name, paid()]).toEqual([name, 1]); }
  });
  it("U2 after prepare-undo it pays nobody, and the fixed build pays once after end-undo", async () => {
    for (const [name, make] of states) {
      await pause(make);
      expect([name, await ops("prepare-undo 501160a dpl_old --apply", "PREPARE UNDO")]).toEqual([name, 0]);
      await oldRuns();
      expect([name, txs.length]).toEqual([name, 0]);
      expect(await ops(`end-undo ${FIXED} --apply`, `END UNDO ON ${FIXED}`)).toBe(0);
      const { releaseEscrow } = await current();
      await releaseEscrow(ID, RECIPIENT);
      expect([name, txs.length]).toEqual([name, 0]); // still closed
      await open();
      for (let i = 0; i < 4; i++) await releaseEscrow(ID, RECIPIENT);
      expect([name, paid()]).toEqual([name, name.startsWith("an old row") ? 0 : 1]);
    }
  });
});

describe.skipIf(!HAS_REDIS)("the retired direct payment script", () => {
  const store = async () => JSON.stringify(await Promise.all((await db.raw("KEYS", "*") as string[]).sort().map(async (k) => [k, await db.raw("DUMP", k)])));
  const favour = (more: object) => db.raw("SET", `task:${TASK}`, JSON.stringify({
    id: TASK, description: "x", claimant: RECIPIENT, bountyUsdc: 2, status: "completed", pendingRelease: true, onChainId: null, ...more,
  }));

  it("D1 a favour with its own escrow gets no second payment from it", async () => {
    await favour({ rewardType: "usdc-v2", escrowTxHash: "0xf", escrowV2Address: "0x" + "99".repeat(20), escrowV2Version: 4 });
    const before = await store();
    const code = await direct();
    expect([paid(), await store(), code]).toEqual([0, before, 1]);
  });

  it("D2 an old escrow, a listed favour and an unknown one get nothing either", async () => {
    for (const more of [{ onChainId: ID }, { rewardType: "usdc" }]) for (const listed of [false, true]) {
      await wipe(); await favour(more);
      if (listed) await db.raw("SADD", "settle:needs-person", String(ID), `task:${TASK}`);
      const before = await store();
      const code = await direct();
      expect([more, listed, paid(), await store(), code]).toEqual([more, listed, 0, before, 1]);
    }
  });

  it("D3 it says why, and it cannot reach a key, a chain or a store", async () => {
    const said = vi.mocked(console.error).mock.calls;
    said.length = 0;
    await direct();
    expect(said.flat().join(" ")).toContain("second payment");
    expect(readFileSync(resolve(__dirname, "../../scripts/settle-direct.ts"), "utf8")).not.toMatch(/process\.env|from "|require\(|import\(/);
  });
});

describe.skipIf(!HAS_REDIS)("unknown results reach the list for a person", () => {
  const listed = async () => (await db.raw("SMEMBERS", "settle:needs-person") as string[]).sort();
  it("L1 an old row whose saved number the chain does not show", async () => {
    await db.raw("SET", ROW, JSON.stringify({ released: true, forwarded: false, forwardTx: "0x" + "9".repeat(64) }));
    await (await current()).releaseEscrow(ID, RECIPIENT);
    expect([paid(), await listed()]).toEqual([0, [String(ID)]]);
  });
  it("L2 a release that landed before its record was saved", async () => {
    escrowStatus = 2;
    await (await current()).releaseEscrow(ID, RECIPIENT);
    expect([paid(), await listed()]).toEqual([0, [String(ID)]]);
  });
  it("L3 a bond with an unknown result, and a confirmed bond leaves the list", async () => {
    vi.resetModules();
    const { assertTaskCompletion } = await import("@/lib/uma-oracle");
    loseReply = true;
    await assertTaskCompletion("lost", "x", RECIPIENT);
    expect(await assertTaskCompletion("fine", "x", RECIPIENT)).not.toBeNull();
    expect(await listed()).toEqual(["bond:lost"]);
  });
  it("L5 each payment that stops for good is on the list, with its reason", async () => {
    const cases: Array<[string, () => unknown, string]> = [
      ["the deadline passed", () => { escrowStatus = 0; deadline = BigInt(1); }, "the escrow deadline passed before the payment went out"],
      ["another wallet holds the claim", () => { holder = "0x" + "99".repeat(20); }, "another wallet holds the claim on chain"],
      ["the transfer fails", () => { revertTransfers = 1; }, "a transfer to the helper failed on chain"],
    ];
    for (const [name, make, why] of cases) {
      await wipe(); txs = []; nonce = 0; escrowStatus = 1; deadline = BigInt(4_000_000_000); holder = null; revertTransfers = 0;
      make();
      await (await current()).releaseEscrow(ID, RECIPIENT);
      holder = null;
      expect([name, paid(), await db.raw("SISMEMBER", "settle:needs-person", ID), await db.raw("HGET", "settle:needs-person:why", ID)]).toEqual([name, 0, 1, why]);
    }
  });
  it("L6 a passed deadline is listed while payouts are closed, and does not count as going out", async () => {
    const waiting = async () => await db.raw("HKEYS", "payouts:waiting");
    await close(); escrowStatus = 0;
    await (await current()).releaseEscrow(ID, RECIPIENT);
    expect(await waiting()).toEqual([`escrow:${ID}`]);
    deadline = BigInt(1);
    await (await current()).releaseEscrow(ID, RECIPIENT);
    expect([txs.length, await waiting(), await db.raw("SISMEMBER", "settle:needs-person", ID)]).toEqual([0, [], 1]);
  });
  it("L7 a failed transfer leaves the list when its replacement pays", async () => {
    revertTransfers = 1;
    const { releaseEscrow } = await current();
    await releaseEscrow(ID, RECIPIENT);
    expect([paid(), await db.raw("SISMEMBER", "settle:needs-person", ID)]).toEqual([0, 1]);
    for (let i = 0; i < 3; i++) await releaseEscrow(ID, RECIPIENT);
    expect([paid(), await db.raw("SISMEMBER", "settle:needs-person", ID)]).toEqual([1, 0]);
  });
  it("L4 a payment that confirms later leaves the list by itself", async () => {
    const { releaseEscrow } = await current();
    const real = chain.waitForTransactionReceipt, look = chain.getTransactionReceipt;
    let hide = true;
    chain.waitForTransactionReceipt = async (a) => { if (txs.at(-1)?.fn === "transfer") throw new Error("timeout"); return real(a); };
    chain.getTransactionReceipt = async (a) => { if (hide) throw new Error("not found"); return look(a); };
    try {
      await releaseEscrow(ID, RECIPIENT);
      await releaseEscrow(ID, RECIPIENT);
      expect(await listed()).toEqual([String(ID)]);
      hide = false;
      await releaseEscrow(ID, RECIPIENT);
      expect([paid(), await listed()]).toEqual([1, []]);
    } finally { chain.waitForTransactionReceipt = real; chain.getTransactionReceipt = look; }
  });
});

describe.skipIf(!HAS_REDIS)("the server payout pause", () => {
  const waiting = async () => (await db.raw("HKEYS", "payouts:waiting") as string[]).sort();
  const many = async (n = 10) => { const { releaseEscrow } = await current(); await Promise.all(Array.from({ length: n }, () => releaseEscrow(ID, RECIPIENT))); };

  it("S1 a missing, broken, closed or unreadable switch sends nothing and lists the payout", async () => {
    for (const value of [null, "{", "true", "1", '"open"', '{"open":"true"}', '{"open":1}', '{"open":false}', "[]"]) {
      await db.raw("DEL", "payouts:waiting", "payouts:server");
      if (value !== null) await db.raw("SET", "payouts:server", value);
      await many();
      expect([value, txs.length, await waiting()]).toEqual([value, 0, [`escrow:${ID}`]]);
    }
    await open();
    const get = redis.get;
    redis.get = (k) => (k === "payouts:server" ? Promise.reject(new Error("unreadable")) : get(k));
    try { await many(); } finally { redis.get = get; }
    expect(txs.length).toBe(0);
    await many(); await many();
    expect([paid(), await waiting()]).toEqual([1, []]);
  });

  it("S2 the pause closes at each step of a payment: at most one, and exactly one after opening", async () => {
    const { releaseEscrow } = await current();
    const atClose = new Set<number>();
    for (const crash of [false, true]) for (let n = 1; n < 60; n++) {
      await wipe(); txs = []; nonce = 0; escrowStatus = 0; await restart();
      let closed = false;
      if (crash) crashAt = { step: n, phase: "after" };
      closeAt = async (s) => { if (s === n && !closed) { closed = true; await close(); } };
      try { await releaseEscrow(ID, RECIPIENT).catch(() => null); }
      finally { closeAt = null; }
      if (!closed) break;
      await restart();
      const before = paid();
      const sends = txs.length;
      for (let i = 0; i < 3; i++) await many();
      expect([n, crash, paid(), txs.length]).toEqual([n, crash, before, sends]); // closed: nothing new leaves
      if (!(await row())?.forwarded) expect(await waiting()).toEqual([`escrow:${ID}`]);
      atClose.add(before);
      await open();
      for (let i = 0; i < 4; i++) await many();
      expect([n, crash, paid(), await waiting()]).toEqual([n, crash, 1, []]);
    }
    expect(atClose).toEqual(new Set([0, 1]));
  });

  it("S3 a payment already on its way is booked while paused, and not sent again", async () => {
    const { releaseEscrow } = await current();
    const real = chain.waitForTransactionReceipt;
    chain.waitForTransactionReceipt = async (a) => { if (txs.at(-1)?.fn === "transfer") throw new Error("timeout"); return real(a); };
    try { expect(await releaseEscrow(ID, RECIPIENT)).toBeNull(); } finally { chain.waitForTransactionReceipt = real; }
    await close();
    expect(await releaseEscrow(ID, RECIPIENT)).toBe(txs.find((t) => t.fn === "transfer")!.hash);
    expect([paid(), await waiting()]).toEqual([1, []]);
  });

  it("S4 the forward retry waits, is listed, and pays once after opening", async () => {
    await close();
    await db.raw("SET", ROW, JSON.stringify({ released: true, forwarded: false, forwardTx: null, forwardRecipient: RECIPIENT }));
    await (await current()).retryForward(ID, RECIPIENT);
    expect([txs.length, await waiting()]).toEqual([0, [`escrow:${ID}`]]);
    await open();
    await many(); await many();
    expect([paid(), await waiting()]).toEqual([1, []]);
  });

  it("S5 a held old row is for a person, so it does not promise to pay on opening", async () => {
    await close();
    await db.raw("SET", ROW, JSON.stringify({ released: true, forwarded: false, forwardTx: null }));
    await many();
    expect([await waiting(), await db.raw("SCARD", "settle:needs-person")]).toEqual([[], 1]);
  });

  it("S5b an old favour that was refunded while it waited no longer promises a payment", async () => {
    await close();
    await many(1);
    expect(await waiting()).toEqual([`escrow:${ID}`]);
    escrowStatus = 3;
    await many(1);
    expect([await waiting(), await db.raw("SMEMBERS", "settle:needs-person"), txs.length]).toEqual([[], [String(ID)], 0]);
  });

  it("S6 a bond is refused while paused and can be asked for again", async () => {
    vi.resetModules();
    const { assertTaskCompletion } = await import("@/lib/uma-oracle");
    await close();
    expect(await assertTaskCompletion(TASK, "x", RECIPIENT)).toBeNull();
    expect([txs.length, await db.raw("SCARD", "settle:needs-person")]).toEqual([0, 0]);
    await open();
    expect(await assertTaskCompletion(TASK, "x", RECIPIENT)).not.toBeNull();
    expect(txs.length).toBe(1);
  });

  it("S6b settling a bond waits for the pause too, and a failed settle is not reported as settled", async () => {
    vi.resetModules();
    const { settleTaskAssertion } = await import("@/lib/uma-oracle");
    const saved = JSON.stringify({ assertionId: "0x" + "1".repeat(64), taskId: TASK, status: "asserted" });
    await db.raw("SET", `uma:${TASK}`, saved);
    await close();
    expect(await settleTaskAssertion(TASK)).toBeNull();
    await db.raw("DEL", "payouts:server");
    expect(await settleTaskAssertion(TASK)).toBeNull();
    expect(txs.length).toBe(0);
    await open();
    const [wait, read] = [chain.waitForTransactionReceipt, chain.readContract];
    chain.readContract = (async () => ({ settlementResolution: true })) as never;
    try {
      chain.waitForTransactionReceipt = (async () => ({ status: "reverted" })) as never;
      expect(await settleTaskAssertion(TASK)).toBeNull();
      expect(await db.raw("GET", `uma:${TASK}`)).toBe(saved);
      chain.waitForTransactionReceipt = wait;
      expect(await settleTaskAssertion(TASK)).toMatchObject({ resolution: true });
    } finally { chain.waitForTransactionReceipt = wait; chain.readContract = read; }
  });

  describe("open for one", () => {
    const POTS = ("0x" + "2".repeat(40)) as `0x${string}`, FAV = ("0x" + "1".repeat(64)) as `0x${string}`, OTHER = "0x" + "99".repeat(20);
    const task = (more: object = {}) => db.raw("SET", `task:${TASK}`, JSON.stringify({ id: TASK, description: "x", claimant: RECIPIENT, bountyUsdc: 2, status: "completed", pendingRelease: true, onChainId: ID, ...more }));
    const person = (nullifier: string) => db.raw("SET", `verified:${RECIPIENT}`, JSON.stringify({ nullifier }));
    /** Opens the way a person does, with the real script. */
    const openOne = async (ref: string) => {
      const { run } = await import("../../scripts/payout-ops");
      const store = { ...redis, scard: (k: string) => db.raw("SCARD", k), scan: (c: string | number, o: { match: string; count: number }) => db.raw("SCAN", c, "MATCH", o.match, "COUNT", o.count) };
      const amount = BigInt(2_000_000), views = { escrow: async () => ({ address: POTS, status: escrowStatus, claimant: relayer, bounty: amount, payout: amount }), pots: async () => ({ amount, payout: amount, funded: true }) };
      return run(["open-one", ref, "--apply"], store as never, views as never, () => {}, async () => `OPEN ONLY ${ref}`);
    };
    const start = async () => { await wipe(); await close(); txs = []; nonce = 0; escrowStatus = 1; feeRate = 0; await restart(); await task(); await person("0xperson-a"); await db.raw("SADD", "task_ids", TASK); };

    it("S6c that favour is paid once, and every other payment waits", async () => {
      const { releaseEscrow, resolveDon } = await current(), { serverReleaseFavour } = await import("@/lib/favour-pots"), { reserveOneSend } = await import("@/lib/needs-person");
      await start(); expect(await openOne(`escrow:${ID}`)).toBe(0);
      await releaseEscrow(8, RECIPIENT); await releaseEscrow(ID, OTHER); await resolveDon(3, true);
      for (const one of [{ ref: "pots:t1", units: BigInt(1) }, undefined]) await expect(serverReleaseFavour(FAV, RECIPIENT as `0x${string}`, POTS, one)).rejects.toThrow("paused");
      expect(await reserveOneSend(redis as never, "uma:attempt:t1", "bond:t1")).toBe(false);
      expect(txs.length).toBe(0);
      for (let i = 0; i < 4; i++) await Promise.all([releaseEscrow(ID, RECIPIENT), releaseEscrow(ID, RECIPIENT), releaseEscrow(ID, OTHER)]);
      expect([paid(), txs.filter((t) => t.fn === "transfer").length]).toEqual([1, 1]);
    });
    const changes: Array<[string, () => Promise<unknown> | unknown]> = [
      ["the name of the favour", () => task({ description: "y" })], ["the helper", () => task({ claimant: OTHER })], ["the World ID person", () => person("0xperson-b")],
      ["the reward", () => task({ bountyUsdc: 3 })], ["the proof", () => task({ proofSubmissionId: "p2" })], ["the escrow", () => task({ onChainId: 8 })], ["the record is gone", () => db.raw("DEL", `task:${TASK}`)],
      ["the World ID record cannot be read", () => db.raw("SET", `verified:${RECIPIENT}`, "{")], ["what the escrow pays", () => { feeRate = 250; }],
    ];
    it("S6d a change at any step before the transfer is booked stops the payment, and nobody else is paid", async () => {
      const { releaseEscrow } = await current();
      for (const [name, change] of changes) {
        let booked = false, stopped = 0;
        for (let n = 1; n < 60 && !booked; n++) {
          await start(); expect([name, await openOne(`escrow:${ID}`)]).toEqual([name, 0]);
          let hit = false; step = 0;
          closeAt = async (s) => { if (s === n && !hit) { hit = true; booked = !!(await row())?.forwardTx; await change(); } };
          try { await releaseEscrow(ID, RECIPIENT); } finally { closeAt = null; }
          if (!hit) break;
          for (let i = 0; i < 3; i++) { await releaseEscrow(ID, RECIPIENT); await releaseEscrow(ID, OTHER); }
          const sent = txs.filter((t) => t.fn === "transfer").length;
          if (booked) expect([name, n, sent <= 1]).toEqual([name, n, true]);
          else if (name !== "what the escrow pays") { expect([name, n, sent]).toEqual([name, n, 0]); stopped++; }
          else { expect([name, n, sent <= 1]).toEqual([name, n, true]); stopped += sent ? 0 : 1; } // the fee can be read before it changes
        }
        expect([name, stopped > 3]).toEqual([name, true]);
      }
    }, 60_000);
    it("S6e an operator release pays only the person and the amount that were shown", async () => {
      const { serverPayoutsOpen } = await import("@/lib/server-payouts"), ref = `pots:${TASK}`, units = BigInt(2_000_000);
      const ready = async () => { await start(); await task({ onChainId: null }); await db.raw("HSET", "payouts:waiting", ref, "{}"); expect(await openOne(ref)).toBe(0); };
      await ready();
      expect(await Promise.all([{ ref, to: RECIPIENT, units }, { ref, to: OTHER, units }, { ref, to: RECIPIENT, units: BigInt(1) }, { ref: `${ref}1`, to: RECIPIENT, units }].map((x) => serverPayoutsOpen(x)))).toEqual([true, false, false, false]);
      for (const change of [() => person("0xperson-b"), () => task({ onChainId: null, claimant: OTHER }), () => db.raw("SET", "payouts:server", JSON.stringify({ open: false, only: ref }))]) {
        await ready(); await change();
        await expect(serverPayoutsOpen({ ref, to: RECIPIENT, units })).resolves.toBe(false);
      }
    });
  });
  it("S7 a bet result waits, keeps the first result, and resolves once", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_DON_ADDRESS", "0x" + "78".repeat(20));
    const { resolveDon } = await import("@/lib/escrow");
    await close();
    expect(await resolveDon(3, true)).toBeNull();
    expect(await resolveDon(3, false)).toBeNull();
    expect([txs.length, await waiting(), JSON.parse(String(await db.raw("HGET", "payouts:waiting", "don:3"))).verified]).toEqual([0, ["don:3"], true]);
    await open();
    loseReply = true;
    await Promise.all(Array.from({ length: 10 }, () => resolveDon(3, true)));
    await resolveDon(3, true);
    expect([txs.filter((t) => t.fn === "resolve" && t.ok).length, await waiting()]).toEqual([1, []]);
  });

  it("S8 the operator release refuses to sign while paused, and a refund to the poster still goes out", async () => {
    await close();
    const { serverReleaseFavour } = await import("@/lib/favour-pots");
    await expect(serverReleaseFavour(`0x${"1".repeat(64)}`, RECIPIENT as `0x${string}`, `0x${"2".repeat(40)}`)).rejects.toThrow("paused");
    expect(txs.length).toBe(0);
    expect(await (await current()).refundEscrow(ID)).toBe(txs[0]?.hash);
    expect([txs[0].fn, txs[0].ok]).toEqual(["refund", true]);
  });
});

describe.skipIf(!HAS_REDIS)("the dispute bond", () => {
  const bonds = () => txs.filter((t) => t.fn === "assertTruth").length;
  it("B1 a lost reply, a repeat and ten calls at once post one bond", async () => {
    vi.resetModules();
    const { assertTaskCompletion } = await import("@/lib/uma-oracle");
    loseReply = true;
    expect(await assertTaskCompletion(TASK, "x", RECIPIENT)).toBeNull();
    await Promise.all(Array.from({ length: 10 }, () => assertTaskCompletion(TASK, "x", RECIPIENT)));
    expect(bonds()).toBe(1);
  });
});
