// Safe parts P2, P3, P4 and P6 (PAYMENT-STATES.md rev 3), against real code paths:
// real Upstash SDK -> local REST shim -> throwaway redis-server on a unix socket,
// real viem signing with a generated throwaway key -> in-memory fake chain.
// The harness is adapted from code review 3 (favour-review3). No network
// beyond 127.0.0.1, no production values, no real keys.
// Runs when redis-server is installed. Without it the suite is skipped and says so.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Redis } from "@upstash/redis";
import {
  createPublicClient, createWalletClient, custom, decodeFunctionData, encodeAbiParameters, erc20Abi,
  keccak256, pad, parseTransaction, recoverTransactionAddress, toEventSelector,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { worldchain } from "viem/chains";

const h = vi.hoisted(() => ({ redis: null as unknown, clients: null as unknown }));
vi.mock("@/lib/redis", () => ({ getRedis: () => h.redis }));
vi.mock("@/lib/escrow", () => ({ USDC_ADDRESS: "0x" + "10".repeat(20), getPayoutClients: () => h.clients }));
vi.mock("@/lib/track", () => ({ trackEvent: vi.fn(async () => {}) }));
import * as fresh from "@/lib/campaign-unlock";
import * as old from "./fixtures/old-campaign-unlock-c56b9c2";
import { trackEvent } from "@/lib/track";
import type { Task } from "@/lib/types";

const HAS_REDIS = spawnSync("redis-server", ["--version"]).status === 0;
if (!HAS_REDIS) console.warn("SKIPPED: redis-server is not installed, so the safe-parts suite did not run.");

const C = "say-it-out-loud"; // pot 10, $2 each: 5 slots, threshold 1, Orb required
const TOKEN = "0x" + "10".repeat(20);
const W = "0x" + "ab".repeat(20);
const W2 = "0x" + "cd".repeat(20);
const BUILD = "build-under-test";
const K = (k: string, w = W) => `unlock:${C}:${k}:${w}`;
const SWITCH = `unlock:${C}:writer`;
const UNITS = "2000000";

// ---------- throwaway Redis behind an Upstash-compatible REST shim ----------
let dir: string, proc: ChildProcess, sock: Socket, server: Server;
let buf = Buffer.alloc(0);
const waiting: Array<(v: unknown) => void> = [];
type Reply = string | number | null | { err: string } | Reply[];
function parse(i: number): [Reply, number] | null {
  const e = buf.indexOf("\r\n", i); if (e < 0) return null;
  const t = String.fromCharCode(buf[i]), line = buf.toString("utf8", i + 1, e), n = e + 2;
  if (t === "+") return [line, n];
  if (t === "-") return [{ err: line }, n];
  if (t === ":") return [Number(line), n];
  if (t === "$") { const l = Number(line); if (l < 0) return [null, n]; if (buf.length < n + l + 2) return null; return [buf.toString("utf8", n, n + l), n + l + 2]; }
  const l = Number(line); if (l < 0) return [null, n];
  const out: Reply[] = []; let p = n;
  for (let j = 0; j < l; j++) { const r = parse(p); if (!r) return null; out.push(r[0]); p = r[1]; }
  return [out, p];
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const raw = (...a: (string | number)[]) => new Promise<any>((res) => {
  waiting.push(res);
  sock.write(`*${a.length}\r\n` + a.map((x) => `$${Buffer.byteLength(String(x))}\r\n${x}\r\n`).join(""));
});

type Fault = "before" | "after" | "drop-after" | void;
let hook: (cmd: string[]) => Fault | Promise<Fault> = () => {};
let afterApply: (cmd: string[], label: string) => void | Promise<void> = () => {};
let seen: string[] = [];
const label = (c: string[]) => {
  const op = String(c[0]).toLowerCase();
  if (op !== "eval") return `${op} ${String(c[1]).split(":").slice(-2)[0]}`;
  const s = c[1];
  const named = /-- script: ([A-Z_]+)/.exec(s);
  if (named) return named[1];
  if (s.includes("rec.leaseOwner = ARGV[1]")) return "ACQUIRE";
  if (s.includes('"DEL"')) return "RELEASE";
  if (s.includes('"no_nonce_record"')) return "CLAIM";
  if (s.includes('"final_revert:"')) return "FINALIZE";
  if (s.includes("result = ARGV[6]")) return "RECORD";
  if (s.includes("table.insert(rec.sends")) return "MARK_SEND";
  if (s.includes('"cap"')) return "RESERVE";
  // Base revision scripts, so the red run can be read.
  if (s.includes("MSET")) return "RESERVE";
  return "EVAL";
};
const enc = (v: unknown): unknown => typeof v === "string" ? (v === "OK" ? v : Buffer.from(v).toString("base64")) : Array.isArray(v) ? v.map(enc) : v;

beforeAll(async () => {
  if (!HAS_REDIS) return;
  dir = mkdtempSync(join(tmpdir(), "favour-safe-"));
  const path = join(dir, "r.sock");
  proc = spawn("redis-server", ["--port", "0", "--unixsocket", path, "--save", "", "--appendonly", "no", "--dir", dir], { stdio: "ignore" });
  for (let i = 0; ; i++) {
    try { sock = await new Promise<Socket>((res, rej) => { const s = connect(path, () => res(s)); s.on("error", rej); }); break; }
    catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 50)); }
  }
  sock.on("data", (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    for (let r = parse(0); buf.length && r; r = buf.length ? parse(0) : null) { buf = buf.subarray(r[1]); waiting.shift()!(r[0]); }
  });
  server = createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", async () => {
      const parsed = JSON.parse(body), many = Array.isArray(parsed[0]);
      const out: unknown[] = [];
      for (const cmd of many ? parsed : [parsed]) {
        const l = label(cmd);
        seen.push(l);
        const f = await hook(cmd);
        if (f === "before") { res.statusCode = 500; return res.end('{"error":"injected before"}'); }
        const v = await raw(...cmd);
        await afterApply(cmd, l);
        if (f === "after") { res.statusCode = 500; return res.end('{"error":"injected after"}'); }
        if (f === "drop-after") return void req.socket.destroy();
        out.push(v && v.err ? { error: v.err } : { result: enc(v) });
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(many ? out : out[0]));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  h.redis = new Redis({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "local-fake", enableTelemetry: false });
});
afterAll(async () => {
  if (!HAS_REDIS) return;
  server?.closeAllConnections?.(); server?.close(); sock?.destroy();
  if (proc && proc.exitCode === null) await new Promise<void>((r) => { proc.once("exit", () => r()); proc.kill("SIGTERM"); });
  rmSync(dir, { recursive: true, force: true });
});

// ---------- fake chain with finality, canonical blocks and Transfer logs ----------
type Tx = {
  hash: string; from: string; to: string; amount: string; nonce: number;
  status: "success" | "reverted" | null; block: number | null; logOverride?: { to?: string; amount?: string };
};
const chain = {
  txs: [] as Tx[], broadcasts: 0, sentHashes: [] as string[], balance: 1000, next: [] as Array<"success" | "reverted" | null>,
  height: 100, finalLag: 0, canonical: new Map<number, string>(), foreign: 0,
  onRaw: null as null | ((accept: () => Promise<string>) => Promise<string>),
};
const rpcErr = (code: number, message: string) => Object.assign(new Error(message), { code });
const hex = (n: number) => "0x" + n.toString(16);
const blockHash = (n: number) => chain.canonical.get(n) ?? ("0x" + n.toString(16).padStart(64, "0"));
const finalized = () => chain.height - chain.finalLag;
const block = (n: number) => ({
  number: hex(n), hash: blockHash(n), parentHash: blockHash(n - 1), timestamp: hex(n), baseFeePerGas: "0x1",
  transactions: [], gasLimit: "0x1c9c380", gasUsed: "0x0", miner: "0x" + "00".repeat(20), difficulty: "0x0",
  extraData: "0x", logsBloom: "0x" + "00".repeat(256), nonce: "0x0000000000000000", receiptsRoot: "0x" + "00".repeat(32),
  sha3Uncles: "0x" + "00".repeat(32), size: "0x1", stateRoot: "0x" + "00".repeat(32), totalDifficulty: "0x0",
  transactionsRoot: "0x" + "00".repeat(32), uncles: [], mixHash: "0x" + "00".repeat(32),
});
const accountTxs = (from: string, upTo = Infinity) =>
  chain.txs.filter((t) => t.from === from && t.block !== null && t.block <= upTo).length;
const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function rpc({ method, params }: { method: string; params: any[] }): Promise<unknown> {
  switch (method) {
    case "eth_chainId": return "0x1e0";
    case "eth_blockNumber": return hex(chain.height);
    case "eth_getTransactionCount": {
      const from = String(params[0]).toLowerCase();
      const n = params[1] === "finalized" ? accountTxs(from, finalized()) : accountTxs(from);
      return hex(n + chain.foreign);
    }
    case "eth_getBlockByNumber": {
      const tag = params[0];
      if (tag === "finalized") return block(finalized());
      if (tag === "latest" || tag === "pending") return block(chain.height);
      return block(Number(tag));
    }
    case "eth_maxPriorityFeePerGas": case "eth_gasPrice": return "0x1";
    case "eth_estimateGas": if (chain.balance < 2) throw rpcErr(3, "execution reverted: ERC20: transfer amount exceeds balance"); return "0xffff";
    case "eth_sendRawTransaction": {
      chain.broadcasts++;
      const rawTx = params[0] as `0x${string}`;
      const hash = keccak256(rawTx);
      chain.sentHashes.push(hash);
      const accept = async () => {
        if (chain.txs.some((t) => t.hash === hash)) throw rpcErr(-32000, "already known");
        const t = parseTransaction(rawTx);
        const from = (await recoverTransactionAddress({ serializedTransaction: rawTx as never })).toLowerCase();
        if ((t.nonce ?? 0) < accountTxs(from) + chain.foreign) throw rpcErr(-32000, "nonce too low");
        const { args } = decodeFunctionData({ abi: erc20Abi, data: t.data! });
        const [to, amount] = args as [string, bigint];
        const status = chain.next.length ? chain.next.shift()! : "success";
        chain.height++;
        chain.txs.push({ hash, from, to: to.toLowerCase(), amount: amount.toString(), nonce: t.nonce ?? 0, status, block: status ? chain.height : null });
        return hash;
      };
      return chain.onRaw ? chain.onRaw(accept) : accept();
    }
    case "eth_getTransactionReceipt": {
      const t = chain.txs.find((x) => x.hash === params[0]);
      if (!t?.status || t.block === null) return null;
      const to = t.logOverride?.to ?? t.to, amount = t.logOverride?.amount ?? t.amount;
      const logs = t.status === "success" ? [{
        address: TOKEN, topics: [TRANSFER, pad(t.from as `0x${string}`), pad(to as `0x${string}`)],
        data: encodeAbiParameters([{ type: "uint256" }], [BigInt(amount)]),
        blockNumber: hex(t.block), blockHash: blockHash(t.block), transactionHash: t.hash, transactionIndex: "0x0", logIndex: "0x0", removed: false,
      }] : [];
      return {
        transactionHash: t.hash, status: t.status === "success" ? "0x1" : "0x0", blockNumber: hex(t.block),
        blockHash: "0x" + t.block.toString(16).padStart(64, "0"), transactionIndex: "0x0", logs, gasUsed: "0x1",
        cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", type: "0x2", from: t.from, to: TOKEN, contractAddress: null,
        logsBloom: "0x" + "00".repeat(256),
      };
    }
    case "eth_getTransactionByHash": return null;
    default: throw rpcErr(-32601, "unexpected " + method);
  }
}
const makeClients = () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const transport = custom({ request: rpc }, { retryDelay: 1, retryCount: 0 });
  const pub = createPublicClient({ chain: worldchain, transport, pollingInterval: 5 });
  // Only the old worker waits for receipts. Shorten that fake wait.
  const wait = pub.waitForTransactionReceipt.bind(pub);
  (pub as unknown as { waitForTransactionReceipt: unknown }).waitForTransactionReceipt =
    (a: Parameters<typeof wait>[0]) => wait({ ...a, timeout: 150, retryCount: 0 });
  return { wallet: { client: createWalletClient({ account, chain: worldchain, transport }), account }, pub };
};
type Clients = ReturnType<typeof makeClients>;
const sender = () => (h.clients as Clients).wallet.account.address;
const NONCE = () => `unlock:relayer:480:${sender().toLowerCase()}`;
const paidTo = (w = W) => chain.txs.filter((t) => t.to === w && t.status === "success").length;
const distinctBroadcasts = () => new Set(chain.sentHashes).size;
const json = async (k: string) => JSON.parse((await raw("GET", k)) ?? "null");
const pay = (w = W) => fresh.tryUnlockPayout(C, w);
const cron = () => fresh.retryPendingUnlocks();
const openSwitch = (build = BUILD) => raw("SET", SWITCH, JSON.stringify({ open: true, build }));
const pauseSwitch = () => raw("SET", SWITCH, JSON.stringify({ open: false, build: BUILD }));
const initNonce = (next = 0) => raw("SET", NONCE(), JSON.stringify({ next }));
const snapshot = async () => ({
  keys: ((await raw("KEYS", "unlock:*")) as string[]).filter((k) => !k.endsWith(":progress:" + W)).sort(),
  retry: await raw("SMEMBERS", "unlock:retry"),
});

let seq = 0;
const task = (claimant = W): Task => ({
  id: `t${++seq}`, poster: "agent:relay", claimant, campaignId: C, description: "post", status: "completed",
  claimantVerification: "orb", verificationResult: { verdict: "pass", reasoning: "ok", confidence: 0.95 },
} as unknown as Task);

const describeRedis = describe.skipIf(!HAS_REDIS);

beforeEach(async () => {
  if (!HAS_REDIS) return;
  await raw("FLUSHALL");
  hook = () => {}; afterApply = () => {}; seen = [];
  Object.assign(chain, { txs: [], broadcasts: 0, sentHashes: [], balance: 1000, next: [], height: 100, finalLag: 0, canonical: new Map(), foreign: 0, onRaw: null });
  h.clients = makeClients();
  vi.stubEnv("VERCEL_DEPLOYMENT_ID", BUILD);
  await openSwitch();
  await initNonce();
  vi.mocked(trackEvent).mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describeRedis("P6 gate for replacement builds", () => {
  it("G1 with no switch saved, a qualifying proof writes no payout state and sends nothing", async () => {
    await raw("DEL", SWITCH);
    const before = await snapshot();
    await fresh.recordCampaignCompletion(task());
    await cron();
    expect(await snapshot()).toEqual(before);
    expect(chain.broadcasts).toBe(0);
  });
  it("G2 a switch that names another build denies this build", async () => {
    await openSwitch("some-other-build");
    const before = await snapshot();
    await pay(); await cron();
    expect(await snapshot()).toEqual(before);
    expect(chain.broadcasts).toBe(0);
  });
  it("G3 a pause between the switch read and the reservation write is denied in that write", async () => {
    hook = async (c) => { if (label(c) === "RESERVE") await pauseSwitch(); };
    const before = await snapshot();
    await pay();
    hook = () => {};
    const after = await snapshot();
    expect(after.retry).toEqual([]);
    expect(await raw("GET", K("state"))).toBeNull();
    expect(await raw("GET", `unlock:${C}:paidCount`)).toBeNull();
    expect(after.keys.filter((k) => !before.keys.includes(k)).every((k) => k.includes(":payout:"))).toBe(true);
    expect(chain.broadcasts).toBe(0);
  });
  it("G4 a pause after the claim stops the broadcast, and reopening sends the same bytes once", async () => {
    hook = async (c) => { if (label(c) === "MARK_SEND") await pauseSwitch(); };
    expect(await pay()).toBeNull();
    hook = () => {};
    expect(chain.broadcasts).toBe(0);
    expect((await json(K("payout"))).state).toBe("signed");
    await cron();
    expect(chain.broadcasts).toBe(0);
    await openSwitch();
    await cron(); await cron();
    expect([paidTo(), distinctBroadcasts()]).toEqual([1, 1]);
  });
  it("G5 (Oscar: only new ones) a helper who qualified while paused is not queued when payouts open", async () => {
    await pauseSwitch();
    await fresh.recordCampaignCompletion(task());
    await openSwitch();
    for (let i = 0; i < 3; i++) await cron();
    expect(await raw("SMEMBERS", "unlock:retry")).toEqual([]);
    expect(chain.broadcasts).toBe(0);
  });
  it("G6 the reservation saves an attempt marker that the live c56b9c2 worker holds on (R6)", async () => {
    chain.finalLag = 50; // the new send stays unresolved
    expect(await pay()).toBeNull();
    const state = await json(K("state"));
    expect(state.payTx).toMatch(/^attempt:[0-9a-f-]{36}$/);
    expect(state.reserved).toBe(true);
    await old.retryPendingUnlocks(); // an old deployment that was not drained
    await old.tryUnlockPayout(C, W);
    expect(chain.broadcasts).toBe(1);
    chain.finalLag = 0;
    await cron();
    expect([paidTo(), distinctBroadcasts()]).toEqual([1, 1]);
  });
  it("G7 no build writes the switch: a full payout leaves it byte for byte unchanged", async () => {
    const before = await raw("GET", SWITCH);
    expect(await pay()).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await raw("GET", SWITCH)).toBe(before);
  });
  it("G8 a missing build ID in the environment denies every write", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    const before = await snapshot();
    await pay();
    expect(await snapshot()).toEqual(before);
    expect(chain.broadcasts).toBe(0);
  });
  it("G9 a payout reserved while open is not claimed or sent after a pause or a build change", async () => {
    hook = (c) => label(c) === "CLAIM" ? "before" : undefined;
    await pay(); hook = () => {};
    expect((await json(K("payout"))).state).toBe("reserved_unsigned");
    const nonceBefore = await raw("GET", NONCE());
    for (const set of [pauseSwitch, () => openSwitch("some-other-build")]) {
      await set();
      await cron(); await pay();
      expect((await json(K("payout"))).state).toBe("reserved_unsigned");
      expect(await raw("GET", NONCE())).toBe(nonceBefore);
      expect(chain.broadcasts).toBe(0);
    }
  });
  it("G10 RULING NEEDED: a proof during the hold counts for nothing; a later proof after opening counts and pays", async () => {
    // Pins today's behaviour for review. Since review 4 finding 1 a paused
    // proof writes no progress, so the helper is not held anywhere. Oscar's
    // NO, ONLY NEW ONES is met for queueing (G5). Whether a new proof after
    // opening may pay this helper is not decided.
    await pauseSwitch();
    expect(await fresh.recordCampaignCompletion(task())).toEqual({ counted: false, unlockTx: null });
    expect(await raw("SCARD", K("progress"))).toBe(0);
    await openSwitch();
    const r = await fresh.recordCampaignCompletion(task());
    expect(r.counted).toBe(true);
    expect(r.unlockTx).toBe(chain.txs[0].hash);
  });
});

describeRedis("P3 generation fence", () => {
  it("F1 (review 3 R5) a late re-send from a worker that lost its lease cannot change the record or send", async () => {
    chain.finalLag = 50;
    let release!: () => void, applied!: () => void;
    const gate = new Promise<void>((r) => (release = r)), isApplied = new Promise<void>((r) => (applied = r));
    let first = true;
    // W1's claim is applied, its reply is lost, and the SDK re-sends it late.
    hook = (c) => { if (first && label(c) === "CLAIM") { first = false; return "drop-after"; } };
    afterApply = async (_c, l) => { if (l === "CLAIM") { afterApply = () => {}; applied(); await gate; } };
    const w1 = pay();
    await isApplied;
    const claimed = await json(K("payout"));
    await raw("DEL", K("lock")); // the 60 s lease expires while W1 waits
    await pay(); // W2 takes over with a new generation and sends the committed bytes
    const afterW2 = await json(K("payout"));
    release(); await w1;
    const afterW1 = await json(K("payout"));
    expect(afterW2.generation).toBe(claimed.generation + 1);
    expect(afterW1.generation).toBe(afterW2.generation);
    expect(afterW1.candidates).toEqual(claimed.candidates);
    expect(afterW1.sends).toEqual(afterW2.sends);
    expect(distinctBroadcasts()).toBe(1);
    chain.finalLag = 0;
    await cron();
    expect([paidTo(), distinctBroadcasts()]).toEqual([1, 1]);
  });
  it("F2 (page reviews 1 and 2, fenced writer) a stale generation is refused in signed and unresolved states", async () => {
    chain.finalLag = 50;
    await pay();
    const rec = await json(K("payout"));
    expect(rec.state).toBe("broadcast_unresolved");
    await pay(); // a takeover adds 1 to the generation
    const now = await json(K("payout"));
    expect(now.generation).toBeGreaterThan(rec.generation);
    // Replay the earlier worker's writes with its old generation.
    const { MARK_SEND, RECORD_SEND_RESULT, FINALIZE } = await import("@/lib/unlock-payout-safety");
    const id = `${C}|${W}`;
    const r = h.redis as Redis;
    expect(await r.eval(MARK_SEND, [K("payout"), SWITCH], [id, String(rec.generation), "late-1", rec.attemptId, BUILD])).toBe("stale");
    expect(await r.eval(RECORD_SEND_RESULT, [K("payout")], [id, String(rec.generation), "late-2", rec.attemptId, "x", "error"])).toBe("stale");
    expect(await r.eval(FINALIZE, [K("payout"), K("state"), "unlock:retry", NONCE(), "unlock:events:pending"],
      [id, String(rec.generation), "late-3", rec.attemptId, rec.candidates[0], "[]", "e", "o", "settled"])).toBe("stale");
    expect(await json(K("payout"))).toEqual(now);
  });
  it("F3 an old worker's unexpired lock blocks the new worker and is left alone", async () => {
    await raw("SET", K("lock"), "1", "PX", 60000);
    expect(await pay()).toBeNull();
    expect([chain.broadcasts, await raw("GET", K("lock"))]).toEqual([0, "1"]);
  });
});

describeRedis("P2 nonce record and signed claim", () => {
  it("N1 (review 3 R2) a dropped reply to the claim is recovered from the committed claim", async () => {
    let dropped = false;
    hook = (c) => { if (!dropped && label(c) === "CLAIM") { dropped = true; return "drop-after"; } };
    await pay();
    hook = () => {};
    for (let i = 0; i < 3; i++) await cron();
    expect(dropped).toBe(true);
    expect([paidTo(), distinctBroadcasts()]).toEqual([1, 1]);
    expect((await json(NONCE())).next).toBe(1);
  });
  it("N2 (review 3 R3) a mined payment whose reply was lost is settled from the saved hash", async () => {
    let n = 0;
    chain.onRaw = async (accept) => { if (n++ === 0) { await accept(); throw new Error("socket closed"); } return accept(); };
    await pay();
    for (let i = 0; i < 3; i++) await cron();
    const s = await json(K("state"));
    expect([paidTo(), s.paid, s.payTx]).toEqual([1, true, chain.txs[0].hash]);
  });
  it("N3 (review 3 R4, page review 1 seq 5) two payouts on one relayer never sign the same nonce into flight", async () => {
    chain.finalLag = 50;
    await Promise.all([pay(), pay(W2)]);
    const nonces = chain.txs.map((t) => t.nonce);
    expect(new Set(nonces).size).toBe(nonces.length);
    expect(chain.txs.length).toBe(1);
    chain.finalLag = 0;
    for (let i = 0; i < 4; i++) await cron();
    expect([paidTo(), paidTo(W2)]).toEqual([1, 1]);
    expect(chain.txs.map((t) => t.nonce).sort()).toEqual([0, 1]);
  });
  it("N4 (page review 2 seq 3) final foreign sends block claims and escalate once, until an operator reset", async () => {
    chain.foreign = 2; // two final transactions this record never saw
    await pay(); await cron();
    expect(chain.broadcasts).toBe(0);
    expect((await json(NONCE())).block).toBeTruthy();
    expect(await raw("LLEN", "unlock:escalations")).toBe(1);
    await raw("SET", NONCE(), JSON.stringify({ next: 2 })); // operator reset after reconciling
    await cron(); await cron();
    expect([paidTo(), distinctBroadcasts()]).toEqual([1, 1]);
  });
  it("N5 (review 3 R1) an empty relayer fails before signing; after a top-up the queue pays once", async () => {
    chain.balance = 0;
    await pay();
    expect(chain.broadcasts).toBe(0);
    expect((await json(K("payout"))).state).toBe("reserved_unsigned");
    chain.balance = 1000;
    for (let i = 0; i < 3; i++) await cron();
    expect([paidTo(), chain.broadcasts]).toEqual([1, 1]);
  });
  it("N6 with no nonce record set by an operator, nothing is claimed or sent", async () => {
    await raw("DEL", NONCE());
    await pay(); await cron();
    expect(chain.broadcasts).toBe(0);
    expect((await json(K("payout"))).state).toBe("reserved_unsigned");
  });
  it("N7 the claim write itself refuses a second payout while one owns the relayer nonce", async () => {
    chain.finalLag = 50;
    await pay(); // W owns nonce 0, unresolved
    await pay(W2); // W2 is reserved; the worker stops before its claim
    const n = await json(NONCE());
    const rec2 = await json(K("payout", W2));
    expect([n.next, rec2.state]).toEqual([1, "reserved_unsigned"]);
    const { CLAIM } = await import("@/lib/unlock-payout-safety");
    const id2 = `${C}|${W2}`;
    // A racing worker that read the record before W's claim, signing the next nonce.
    const res = await (h.redis as Redis).eval(CLAIM, [K("payout", W2), NONCE(), SWITCH, "unlock:escalations"],
      [id2, String(rec2.generation), "race-1", rec2.attemptId, 1, "0x00", "0x" + "99".repeat(32), 1, BUILD, sender().toLowerCase(), `${id2}|${rec2.attemptId}`]);
    expect(res).toBe("nonce_busy");
    expect(await json(K("payout", W2))).toEqual(rec2);
    expect(await json(NONCE())).toEqual(n);
  });
});

describeRedis("P4 final evidence", () => {
  it("E1 a success that is not final yet is not paid; it settles once final", async () => {
    chain.finalLag = 50;
    expect(await pay()).toBeNull();
    expect((await json(K("state"))).paid).toBe(false);
    chain.finalLag = 0;
    expect((await cron()).settled).toBe(1);
    expect([paidTo(), distinctBroadcasts()]).toEqual([1, 1]);
  });
  it("E2 (page review 1 seq 4) a non-final revert starts no fresh attempt; a reorganisation to success settles it", async () => {
    chain.finalLag = 50; chain.next = ["reverted"];
    await pay(); await cron(); await cron();
    expect(distinctBroadcasts()).toBe(1);
    chain.txs[0].status = "success"; // the canonical chain changes before finality
    chain.finalLag = 0;
    await cron();
    expect([paidTo(), distinctBroadcasts()]).toEqual([1, 1]);
  });
  it("E3 a final success whose Transfer event pays a different amount or person is never settled", async () => {
    chain.finalLag = 50;
    await pay();
    chain.txs[0].logOverride = { amount: "1" };
    chain.finalLag = 0;
    await cron();
    expect((await json(K("state"))).paid).toBe(false);
    chain.txs[0].logOverride = { to: W2 };
    await cron();
    expect((await json(K("state"))).paid).toBe(false);
    expect(distinctBroadcasts()).toBe(1);
  });
  it("E4 a receipt whose block is no longer canonical is not final", async () => {
    chain.finalLag = 50;
    await pay();
    chain.canonical.set(chain.txs[0].block!, "0x" + "ee".repeat(32));
    chain.finalLag = 0;
    await cron();
    expect((await json(K("state"))).paid).toBe(false);
    chain.canonical.clear();
    await cron();
    expect((await json(K("state"))).paid).toBe(true);
  });
  it("E5 a final revert holds for reconciliation, keeps the slot, frees the nonce and never resends", async () => {
    chain.next = ["reverted"];
    await pay();
    for (let i = 0; i < 3; i++) { await cron(); await pay(); }
    const rec = await json(K("payout"));
    expect(rec.state).toBe("needs_reconciliation");
    expect([chain.broadcasts, distinctBroadcasts()]).toEqual([1, 1]);
    expect(await raw("GET", `unlock:${C}:paidCount`)).toBe("1");
    expect((await json(NONCE())).owner).toBeUndefined();
  });
  it("E6 one terminal write sets paid, clears the exact queue members and records one event", async () => {
    chain.finalLag = 50;
    await pay();
    await raw("SADD", "unlock:retry", `${C}|0x${"AB".repeat(20)}`); // a mixed-case cron entry
    chain.finalLag = 0;
    await cron(); await cron();
    expect(await raw("SMEMBERS", "unlock:retry")).toEqual([]);
    expect((await json(K("state"))).payTx).toBe(chain.txs[0].hash);
    expect(await raw("SMEMBERS", "unlock:events:pending")).toEqual([]);
    expect(vi.mocked(trackEvent).mock.calls.filter((c) => c[0] === "unlock_paid").length).toBe(1);
  });
});

describeRedis("unchanged behaviour, moved from the unit suite to real Redis", () => {
  it("U1 pays exactly once at the threshold, and is idempotent after", async () => {
    const r = await fresh.recordCampaignCompletion(task());
    expect(r.unlockTx).toBe(chain.txs[0].hash);
    expect(chain.txs[0]).toMatchObject({ to: W, amount: UNITS });
    expect(await pay()).toBe(r.unlockTx);
    expect(chain.broadcasts).toBe(1);
  });
  it("U2 repeating the same task counts once and can never pay twice", async () => {
    const same = task();
    for (let i = 0; i < 5; i++) await fresh.recordCampaignCompletion(same);
    expect(Number(await raw("SCARD", K("progress")))).toBe(1);
    expect(chain.broadcasts).toBe(1);
  });
  it("U3 thirty concurrent workers for one wallet broadcast once", async () => {
    await Promise.all(Array.from({ length: 30 }, () => pay()));
    for (let i = 0; i < 3; i++) await cron();
    expect([paidTo(), distinctBroadcasts()]).toEqual([1, 1]);
  });
  it("U4 never pays past the pot", async () => {
    for (let u = 0; u < 7; u++) await fresh.recordCampaignCompletion(task("0x" + String(u + 10).padStart(40, "0")));
    for (let i = 0; i < 3; i++) await cron();
    expect(chain.txs.filter((t) => t.status === "success").length).toBe(5);
    expect(await raw("GET", `unlock:${C}:paidCount`)).toBe("5");
  });
  it("U6 progress counts distinct tasks and caps at maxCountedPerUser", async () => {
    const { getCampaign } = await import("@/lib/campaigns");
    const max = getCampaign(C)!.unlock!.maxCountedPerUser;
    for (let i = 0; i < max + 3; i++) await fresh.recordCampaignCompletion(task());
    expect(Number(await raw("SCARD", K("progress")))).toBe(max);
    expect([paidTo(), distinctBroadcasts()]).toEqual([1, 1]);
  });
  it("U5 every Redis step failing before or after its write never sends twice", async () => {
    await pay();
    const steps = [...seen];
    const double: string[] = [];
    for (let i = 0; i < steps.length; i++) for (const f of ["before", "after", "drop-after"] as const) {
      await raw("FLUSHALL"); await openSwitch(); await initNonce();
      Object.assign(chain, { txs: [], broadcasts: 0, sentHashes: [] });
      let n = 0;
      hook = () => { const at = n++; return at === i ? f : undefined; };
      await pay().catch(() => {});
      hook = () => {};
      await raw("DEL", K("lock"));
      await cron(); await cron();
      if (distinctBroadcasts() > 1 || paidTo() > 1) double.push(`${steps[i]} ${f}`);
    }
    expect(double).toEqual([]);
  });
});

describeRedis("not built (P1, P5): held, with zero double sends", () => {
  it("H1 (review 3 R7) a failed reservation write leaves nothing queued; P1 would queue it", async () => {
    hook = (c) => label(c) === "RESERVE" ? "before" : undefined;
    await pay(); hook = () => {};
    await cron();
    expect(chain.broadcasts).toBe(0);
  });
  it("H2 (review 3 R8) after a final revert there is no automatic replacement", async () => {
    chain.next = ["reverted", "reverted"];
    for (let i = 0; i < 5; i++) await pay();
    expect(chain.broadcasts).toBe(1);
  });
  it("H3 (review 3 R9) a signer change holds an unsigned payout", async () => {
    hook = (c) => label(c) === "CLAIM" ? "before" : undefined;
    await pay(); hook = () => {};
    h.clients = makeClients();
    await cron();
    expect(chain.broadcasts).toBe(0);
    expect((await json(K("payout"))).state).toBe("reserved_unsigned");
  });
  it("H6 (favour9 review) a payout signed by another wallet is never broadcast by this signer", async () => {
    // A record signed before the payout wallet change (by the escrow key) and
    // not yet sent: the new signer holds it, even with payouts open.
    hook = async (c) => { if (label(c) === "MARK_SEND") await pauseSwitch(); };
    await pay(); hook = () => {};
    expect((await json(K("payout"))).state).toBe("signed");
    h.clients = makeClients();
    await openSwitch();
    await cron(); await cron(); await pay();
    expect(chain.broadcasts).toBe(0);
    expect((await json(K("payout"))).state).toBe("signed");
  });
  it("H7 (favour9 review) an unresolved send by another wallet settles from evidence only, never resent", async () => {
    chain.finalLag = 50;
    await pay();
    expect((await json(K("payout"))).state).toBe("broadcast_unresolved");
    const sent = chain.broadcasts;
    h.clients = makeClients();
    await cron(); await cron();
    expect(chain.broadcasts).toBe(sent);
    chain.finalLag = 0;
    await cron();
    expect(chain.broadcasts).toBe(sent);
    expect([(await json(K("state"))).paid, paidTo(), distinctBroadcasts()]).toEqual([true, 1, 1]);
  });
  it("H4 (review 3 R10) an old hashless reservation is held, never resent", async () => {
    const saved = h.clients; h.clients = null;
    await old.tryUnlockPayout(C, W); // old worker without a signer reserves and queues
    h.clients = saved;
    for (let i = 0; i < 3; i++) await cron();
    expect(chain.broadcasts).toBe(0);
  });
  it("H5 an old row with a real hash is held, not settled or resent (legacy exits not built)", async () => {
    await raw("SET", K("state"), JSON.stringify({ reserved: true, paid: false, payTx: "0x" + "77".repeat(32) }));
    await raw("SADD", "unlock:retry", `${C}|${W}`);
    await cron(); await pay();
    expect(chain.broadcasts).toBe(0);
    // Review 4 finding 4: held on purpose. The base settled this row from its
    // saved receipt alone; it stays unpaid and queued until a legacy exit
    // with final, canonical evidence is defined and reviewed.
    expect((await json(K("state"))).paid).toBe(false);
    expect(await raw("SMEMBERS", "unlock:retry")).toEqual([`${C}|${W}`]);
  });
});

// ---------- review 4 blocking findings, reproduced first ----------
const unlockStorage = async () => {
  const keys = ((await raw("KEYS", "unlock:*")) as string[]).sort();
  return JSON.stringify(await Promise.all(keys.map(async (key) => [key, await raw("DUMP", key)])));
};
const setGate = (mode: "paused" | "wrong build") => mode === "paused" ? pauseSwitch() : openSwitch("other-build");

describeRedis("review 4 finding 1: a paused or wrong-build writer writes nothing", () => {
  it.each(["paused", "wrong build"] as const)("C1 %s proof leaves every unlock key unchanged", async (mode) => {
    await setGate(mode);
    const before = await unlockStorage();
    const r = await fresh.recordCampaignCompletion(task());
    expect(r).toEqual({ counted: false, unlockTx: null });
    expect(chain.broadcasts).toBe(0);
    expect(await raw("SCARD", K("progress"))).toBe(0);
    expect((await unlockStorage()) === before).toBe(true);
  });
  it.each(["paused", "wrong build"] as const)("C2 %s retry leaves a reserved attempt and a pending event unchanged", async (mode) => {
    hook = (c) => label(c) === "CLAIM" ? "before" : undefined;
    await pay();
    hook = () => {};
    await raw("SADD", "unlock:events:pending", `${C}|${W2}|0x${"77".repeat(32)}`);
    const generation = (await json(K("payout"))).generation;
    await setGate(mode);
    const before = await unlockStorage();
    await cron(); await pay();
    expect(chain.broadcasts).toBe(0);
    expect((await json(K("payout"))).generation).toBe(generation);
    expect(trackEvent).not.toHaveBeenCalled();
    expect((await unlockStorage()) === before).toBe(true);
  });
  it.each(["paused", "wrong build"] as const)("C3 %s retry does not settle an in-flight payout", async (mode) => {
    chain.finalLag = 50;
    await pay();
    expect(chain.broadcasts).toBe(1);
    chain.finalLag = 0;
    await setGate(mode);
    const before = await unlockStorage();
    await cron(); await pay();
    expect(chain.broadcasts).toBe(1);
    expect((await json(K("state"))).paid).toBe(false);
    expect((await unlockStorage()) === before).toBe(true);
    await openSwitch();
    await cron();
    expect((await json(K("state"))).paid).toBe(true);
  });
  it("C4 a pause after the send authorization, before its reply, prevents the send", async () => {
    let paused = false;
    afterApply = async (_c, step) => { if (step === "MARK_SEND" && !paused) { paused = true; await pauseSwitch(); } };
    await pay();
    expect(paused).toBe(true);
    expect(chain.broadcasts).toBe(0);
    expect(await raw("SCARD", `unlock:${C}:sending`)).toBe(0);
    await openSwitch();
    await cron();
    expect([paidTo(), distinctBroadcasts()]).toEqual([1, 1]);
  });
  it("C5 the settled-row cleanup writes nothing while paused", async () => {
    await pay();
    await raw("SADD", "unlock:retry", `${C}|${W}`);
    await pauseSwitch();
    const before = await unlockStorage();
    await cron(); await pay();
    expect((await unlockStorage()) === before).toBe(true);
    await openSwitch();
    await cron();
    expect(await raw("SCARD", "unlock:retry")).toBe(0);
  });
  it("S1 a pause that lands at the settlement write leaves the payout unpaid and in flight", async () => {
    chain.finalLag = 50;
    await pay();
    const nonce = await json(NONCE());
    chain.finalLag = 0;
    let paused = false;
    hook = async (c) => { if (label(c) === "FINALIZE" && !paused) { paused = true; await pauseSwitch(); } };
    await cron();
    hook = () => {};
    expect(paused).toBe(true);
    expect((await json(K("state"))).paid).toBe(false);
    expect((await json(K("payout"))).state).toBe("broadcast_unresolved");
    expect(await json(NONCE())).toEqual(nonce);
    expect(await raw("SCARD", "unlock:events:pending")).toBe(0);
    await openSwitch();
    await cron();
    expect([(await json(K("state"))).paid, paidTo(), distinctBroadcasts()]).toEqual([true, 1, 1]);
  });
  it("S2 a pause that lands at the send-result write appends nothing and still drains the marker", async () => {
    chain.finalLag = 50;
    let paused = false;
    hook = async (c) => { if (label(c) === "RECORD" && !paused) { paused = true; await pauseSwitch(); } };
    await pay();
    hook = () => {};
    expect(paused).toBe(true);
    expect((await json(K("payout"))).sends).toHaveLength(1);
    expect(await raw("SCARD", `unlock:${C}:sending`)).toBe(0);
    expect(chain.broadcasts).toBe(1);
  });
  it("C6 a pause is confirmed only after sends authorized before it have drained", async () => {
    const { pauseStatus } = await import("@/lib/campaign-unlock");
    let release!: () => void, inSend!: () => void;
    const gate = new Promise<void>((r) => (release = r)), sending = new Promise<void>((r) => (inSend = r));
    chain.finalLag = 50;
    chain.onRaw = async (accept) => { inSend(); await gate; return accept(); };
    const w = pay();
    await sending;
    await pauseSwitch();
    const during = await pauseStatus(C);
    release(); await w;
    const after = await pauseStatus(C);
    expect(during).toEqual({ open: false, inFlight: 1, confirmed: false });
    expect(after).toEqual({ open: false, inFlight: 0, confirmed: true });
    expect(chain.broadcasts).toBe(1);
    await openSwitch();
    expect((await pauseStatus(C)).confirmed).toBe(false);
  });
});

describeRedis("review 4 finding 2: a paid event is recorded once per payout", () => {
  it("D1 a failed delivery stays pending and is delivered once on recovery", async () => {
    vi.mocked(trackEvent).mockRejectedValueOnce(new Error("test delivery failed"));
    expect(await pay()).toMatch(/^0x[0-9a-f]{64}$/);
    const pendingAfterFailure = await raw("SCARD", "unlock:events:pending");
    await cron(); await cron();
    expect(pendingAfterFailure).toBe(1);
    expect(trackEvent).toHaveBeenCalledTimes(2);
    expect(await raw("SCARD", "unlock:events:pending")).toBe(0);
  });
  it("D2 two overlapping replays deliver one pending event once", async () => {
    let allow!: () => void, started!: () => void;
    const wait = new Promise<void>((r) => (allow = r)), begun = new Promise<void>((r) => (started = r));
    vi.mocked(trackEvent).mockImplementationOnce(async () => { started(); await wait; });
    await raw("SADD", "unlock:events:pending", `${C}|${W}|0x${"77".repeat(32)}`);
    const first = cron();
    await begun;
    try { await cron(); } finally { allow(); await first; }
    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect(await raw("SCARD", "unlock:events:pending")).toBe(0);
  });
  it("D3 the tracked write is keyed by payout ID", async () => {
    await pay();
    expect(vi.mocked(trackEvent).mock.calls).toEqual([["unlock_paid", { campaignId: C, amount: 2 }, { once: `${C}|${W}` }]]);
  });
  it("D4 track.ts counts one payout once, however often it is replayed", async () => {
    const real = await vi.importActual<typeof import("@/lib/track")>("@/lib/track");
    for (let i = 0; i < 3; i++) await real.trackEvent("unlock_paid", { campaignId: C, amount: 2 }, { once: `${C}|${W}` });
    await real.trackEvent("unlock_paid", { campaignId: C, amount: 2 }, { once: `${C}|${W2}` });
    expect(await raw("HGET", "events:counts", "unlock_paid")).toBe("2");
    expect(await raw("LLEN", "events:log")).toBe(2);
  });
});

describeRedis("review 4 finding 3: a failed claim logs no signed bytes", () => {
  it("L1 no logged argument carries the signed bytes or the error object", async () => {
    let signedBytes = "";
    hook = (cmd) => {
      if (label(cmd) !== "CLAIM") return;
      signedBytes = cmd.find((a) => typeof a === "string" && /^0x[0-9a-f]{120,}$/i.test(a)) ?? "";
      return "before";
    };
    await pay();
    const calls = [...vi.mocked(console.error).mock.calls, ...vi.mocked(console.log).mock.calls];
    const text = calls.flat().map((a) => a instanceof Error ? `${a.message} ${a.stack} ${JSON.stringify(a)}` : typeof a === "string" ? a : JSON.stringify(a)).join("\n");
    expect(signedBytes.length > 0).toBe(true);
    expect(calls.length > 0).toBe(true);
    expect(text.includes(signedBytes.slice(2))).toBe(false);
    expect(calls.flat().some((a) => a instanceof Error)).toBe(false);
    expect(chain.broadcasts).toBe(0);
  });
});
