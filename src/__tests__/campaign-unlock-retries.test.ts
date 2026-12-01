import { mockUnlockEval } from "./campaign-unlock-redis-fixture";
import { beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  values: new Map<string, unknown>(), retry: new Set<string>(),
  send: vi.fn(), wait: vi.fn(), receipt: vi.fn(),
  failSave: null as null | "attempt" | "claim" | "hash" | "paid",
}));
vi.mock("@/lib/redis", () => ({
  getRedis: () => ({
    eval: (...args: Parameters<ReturnType<typeof mockUnlockEval>>) => mockUnlockEval(
      fake.values, (_, member) => fake.retry.add(member),
      () => fake.failSave === "attempt", () => fake.failSave === "claim",
    )(...args),
    get: async (key: string) => fake.values.get(key) ?? null,
    set: async (key: string, value: unknown, opts?: { nx?: boolean }) => {
      if (opts?.nx && fake.values.has(key)) return null;
      if (fake.failSave === "attempt" && key.includes(":attempt:") && opts?.nx) throw new Error("attempt store unavailable");
      const row = (typeof value === "string" && value.startsWith("{") ? JSON.parse(value) : value) as { hash?: string; paid?: boolean } | undefined;
      if (fake.failSave === "hash" && key.includes(":attempt:") && row?.hash) throw new Error("hash store unavailable");
      if (fake.failSave === "paid" && row?.paid) throw new Error("paid store unavailable");
      fake.values.set(key, value);
      return "OK";
    },
    incr: async (key: string) => { const n = Number(fake.values.get(key) ?? 0) + 1; fake.values.set(key, n); return n; },
    decr: async (key: string) => { const n = Number(fake.values.get(key) ?? 0) - 1; fake.values.set(key, n); return n; },
    del: async (key: string) => fake.values.delete(key),
    sadd: async (_: string, member: string) => fake.retry.add(member),
    srem: async (_: string, member: string) => fake.retry.delete(member),
    smembers: async () => [...fake.retry],
  }),
}));
vi.mock("@/lib/escrow", () => ({
  USDC_ADDRESS: "0x" + "10".repeat(20),
  getPayoutClients: () => ({
    pub: { waitForTransactionReceipt: fake.wait, getTransactionReceipt: fake.receipt },
    wallet: { client: { writeContract: fake.send }, account: { address: "0x" + "11".repeat(20) } },
  }),
}));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));

import { retryPendingUnlocks, tryUnlockPayout } from "@/lib/campaign-unlock";

const wallet = "0x" + "ab".repeat(20);
const campaign = "say-it-out-loud";
const hash = "0x" + "33".repeat(32);
const attemptKey = `unlock:${campaign}:attempt:${wallet}`;
const stateKey = `unlock:${campaign}:state:${wallet}`;
const success = { transactionHash: hash, status: "success" };
const tryPayout = () => tryUnlockPayout(campaign, wallet);
const attempt = () => JSON.parse(String(fake.values.get(attemptKey)));

beforeEach(() => {
  vi.resetAllMocks();
  fake.values.clear();
  fake.retry.clear();
  fake.failSave = null;
  fake.send.mockResolvedValue(hash);
  fake.wait.mockResolvedValue(success);
  fake.receipt.mockResolvedValue(success);
});

it("saves the attempt before broadcast and saves its hash before waiting", async () => {
  fake.send.mockImplementationOnce(async () => {
    expect(attempt()).toMatchObject({ campaignId: campaign, recipient: wallet, amountUnits: "2000000", chainId: 480, hash: null });
    return hash;
  });
  fake.wait.mockImplementationOnce(async () => { expect(attempt().hash).toBe(hash); return success; });
  expect(await tryPayout()).toBe(hash);
});

it("reconciles a failed wait from the saved hash without a second broadcast", async () => {
  fake.wait.mockRejectedValueOnce(new Error("wait interrupted"));
  expect(await tryPayout()).toBeNull();
  expect(attempt().hash).toBe(hash);
  expect((await retryPendingUnlocks()).settled).toBe(1);
  expect(fake.send).toHaveBeenCalledTimes(1);
});

it("holds a broadcast whose reply was lost and an old hashless retry", async () => {
  fake.send.mockRejectedValueOnce(new Error("reply lost"));
  expect(await tryPayout()).toBeNull();
  expect(await tryPayout()).toBeNull();
  expect(fake.send).toHaveBeenCalledTimes(1);

  fake.values.clear();
  fake.values.set(stateKey, JSON.stringify({ reserved: true, paid: false, payTx: null }));
  expect(await tryPayout()).toBeNull();
  expect(fake.send).toHaveBeenCalledTimes(1);
});

it("permits only one worker to broadcast even after an old lock expires", async () => {
  let resume!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  fake.send.mockImplementationOnce(async () => {
    entered();
    await new Promise<void>((resolve) => { resume = resolve; });
    return hash;
  });
  const first = tryPayout();
  await started;
  expect(await tryPayout()).toBeNull();
  fake.values.delete(`unlock:${campaign}:lock:${wallet}`);
  expect(await tryPayout()).toBeNull();
  resume();
  expect(await first).toBe(hash);
  expect(fake.send).toHaveBeenCalledTimes(1);
});

it.each(["attempt", "hash", "paid"] as const)("handles a failed %s save without resending the same attempt", async (point) => {
  fake.failSave = point;
  expect(await tryPayout()).toBeNull();
  const initialCalls = point === "attempt" ? 0 : 1;
  expect(fake.send).toHaveBeenCalledTimes(initialCalls);
  fake.failSave = null;
  if (point !== "attempt") await retryPendingUnlocks();
  expect(fake.send).toHaveBeenCalledTimes(initialCalls);
});

it("preserves the reverted hash and holds if the next receipt read is inconclusive", async () => {
  fake.wait.mockResolvedValue({ transactionHash: hash, status: "reverted" });
  fake.receipt.mockRejectedValue(new Error("receipt unavailable"));
  expect(await tryPayout()).toBeNull();
  expect(await tryPayout()).toBeNull();
  expect(attempt().hash).toBe(hash);
  expect(fake.send).toHaveBeenCalledTimes(1);
});

it("defers to an active old worker lock", async () => {
  const lockKey = `unlock:${campaign}:lock:${wallet}`;
  fake.values.set(lockKey, "1");
  expect(await tryPayout()).toBeNull();
  expect(fake.send).not.toHaveBeenCalled();
  expect(fake.values.get(lockKey)).toBe("1");
});

it("cleans the original mixed-case queue member when a saved transfer settles", async () => {
  fake.values.set(stateKey, JSON.stringify({ reserved: true, paid: false, payTx: hash }));
  fake.retry.add(`${campaign}|0x${wallet.slice(2).toUpperCase()}`);
  expect((await retryPendingUnlocks()).settled).toBe(1);
  expect(fake.retry.size).toBe(0);
  expect(fake.send).not.toHaveBeenCalled();
});

it("allows one replacement after a confirmed revert and keeps the same budget slot", async () => {
  const retryHash = "0x" + "44".repeat(32);
  fake.send.mockResolvedValueOnce(hash).mockResolvedValueOnce(retryHash);
  fake.wait.mockResolvedValueOnce({ transactionHash: hash, status: "reverted" })
    .mockResolvedValueOnce({ transactionHash: retryHash, status: "reverted" });
  fake.receipt.mockImplementation(async (args: { hash: string }) => ({ transactionHash: args.hash, status: "reverted" }));
  expect(await tryPayout()).toBeNull();
  expect(await tryPayout()).toBeNull();
  expect(await tryPayout()).toBeNull();
  expect(fake.send).toHaveBeenCalledTimes(2);
  expect(fake.values.get(`unlock:${campaign}:paidCount`)).toBe(1);
});

it("resumes an atomically reserved payout that was never claimed for sending", async () => {
  fake.failSave = "claim";
  expect(await tryPayout()).toBeNull();
  expect(fake.send).not.toHaveBeenCalled();
  expect(attempt().phase).toBe("ready");
  expect(JSON.parse(String(fake.values.get(stateKey))).reserved).toBe(true);
  expect(fake.values.get(`unlock:${campaign}:paidCount`)).toBe(1);
  fake.failSave = null;
  expect(await tryPayout()).toBe(hash);
  expect(fake.send).toHaveBeenCalledTimes(1);
  expect(fake.values.get(`unlock:${campaign}:paidCount`)).toBe(1);
});
