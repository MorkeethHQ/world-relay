// Every transfer the SERVER signs with a plain key has no contract behind it to
// refuse a second one. These tests replay a lost reply, a crash at each step and
// many workers at once against a fake chain and a throwaway Redis. No network.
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
async function io<T>(run: () => Promise<T> | T): Promise<T> {
  if (dead) throw new Error("process is dead");
  const mine = ++step;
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
  smembers: (k: string) => io(() => db.raw("SMEMBERS", k)),
  eval: (s: string, keys: string[], args: Array<string | number>) => io(() => db.raw("EVAL", s, keys.length, ...keys, ...args)),
};

// ---------- fake chain ----------
const ABI = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
  "function releasePayment(uint256 id)",
  "function claimTask(uint256 id)",
  "function assertTruth(bytes, address, address, address, uint64, address, uint256, bytes32, bytes32)",
]);
type Req = { nonce: number; fn: string; to?: string };
type Tx = { hash: string; fn: string; to?: string; ok: boolean; block: number };
let txs: Tx[] = [], nonce = 0, height = 100, finalized = 0, escrowStatus = 1, relayer = "";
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
  if (req.fn === "claimTask") { ok = escrowStatus === 0; if (ok) escrowStatus = 1; }
  if (req.fn === "transfer" && revertTransfers > 0) { ok = false; revertTransfers--; }
  txs.push({ hash, fn: req.fn, to: req.to, ok, block: height });
  if (loseReply) { loseReply = false; throw new Error("reply lost after the network took it"); }
  return hash;
}
const chain = {
  readContract: ({ functionName }: { functionName: string }) => io(() =>
    functionName === "getTask" ? { status: escrowStatus, claimant: relayer, bounty: BigInt(2_000_000) }
      : functionName === "balanceOf" ? BigInt(1_000_000_000) : BigInt(0)),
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
/** The dead process is gone and its 2 minute lock has run out. */
const restart = async () => { dead = false; crashAt = null; step = 0; await db.raw("DEL", `settle:lock:${ID}`); };

/** Runs the real operator script once, with its own argv. */
async function direct() {
  vi.resetModules();
  const argv = process.argv;
  process.argv = ["node", "settle-direct.ts", TASK, "--live"];
  let done = false;
  const exit = vi.spyOn(process, "exit").mockImplementation((() => { done = true; }) as never);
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
}

beforeAll(async () => {
  if (!HAS_REDIS) return;
  db = await startRedis();
  relayer = (await import("viem/accounts")).privateKeyToAccount(KEY as `0x${string}`).address;
});
afterAll(async () => { if (HAS_REDIS) await db.stop(); vi.unstubAllEnvs(); });
beforeEach(async () => {
  if (!HAS_REDIS) return;
  await db.raw("FLUSHALL");
  world.redis = redis; world.chain = chain;
  txs = []; nonce = 0; height = 100; finalized = 1_000_000; escrowStatus = 1; revertTransfers = 0; loseReply = false;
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
      await db.raw("FLUSHALL"); txs = []; nonce = 0; escrowStatus = 1; await restart();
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
      await db.raw("FLUSHALL"); txs = []; nonce = 0; escrowStatus = 0; await restart();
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

describe.skipIf(!HAS_REDIS)("the direct payment script", () => {
  it("D1 a lost reply, then a second run: one payment", async () => {
    loseReply = true;
    await direct();
    expect(paid()).toBe(1);
    await direct();
    expect(paid()).toBe(1);
  });

  it("D2 a stop at each step, then another run and the hourly worker: never two payments", async () => {
    const counts: number[] = [];
    for (const phase of ["before", "after"] as const) for (let n = 1; n < 20; n++) {
      const task = await db.raw("GET", `task:${TASK}`);
      await db.raw("FLUSHALL"); await db.raw("SET", `task:${TASK}`, String(task).replace(/"settlementTx":"[^"]*"/, '"settlementTx":null').replace('"pendingRelease":false', '"pendingRelease":true'));
      txs = []; nonce = 0; escrowStatus = 1; await restart();
      crashAt = { step: n, phase };
      await direct();
      if (!dead) break;
      await restart();
      await direct();
      await (await current()).releaseEscrow(ID, RECIPIENT);
      counts.push(paid());
    }
    expect(counts.length).toBeGreaterThan(8);
    expect(Math.max(...counts)).toBe(1);
  });

  it("D5 the script and the hourly worker at the same moment pay once", async () => {
    const { releaseEscrow } = await current();
    for (let i = 0; i < 10; i++) {
      await db.raw("DEL", ROW, `settle:release:${ID}`); txs = []; nonce = 0; escrowStatus = 1;
      await db.raw("SET", `task:${TASK}`, JSON.stringify({ id: TASK, description: "x", claimant: RECIPIENT, bountyUsdc: 2, status: "completed", pendingRelease: true, onChainId: ID }));
      const late = new Promise((r) => setTimeout(r, i)).then(() => releaseEscrow(ID, RECIPIENT));
      await Promise.all([direct(), late]);
      await releaseEscrow(ID, RECIPIENT);
      expect(paid()).toBeLessThanOrEqual(1);
    }
  });

  it("D3 a clean run pays, closes the favour and pays nothing the second time", async () => {
    await direct();
    expect(paid()).toBe(1);
    expect(await row(`task:${TASK}`)).toMatchObject({ pendingRelease: false, settlementTx: txs[0].hash });
    expect(await row()).toMatchObject({ forwarded: true, forwardTx: txs[0].hash });
    expect(await (await current()).releaseEscrow(ID, RECIPIENT)).toBe(txs[0].hash);
    expect(paid()).toBe(1);
  });

  it("D4 it refuses a favour the escrow worker already paid or started", async () => {
    await db.raw("SET", ROW, JSON.stringify({ released: true, forwarded: false, forwardTx: null, forwardRecipient: RECIPIENT }));
    await direct();
    expect(paid()).toBe(0);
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
