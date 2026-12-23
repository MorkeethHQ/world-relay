import { beforeEach, expect, it, vi } from "vitest";
import { encodeFunctionData, keccak256 } from "viem";

const chain = vi.hoisted(() => ({
  readContract: vi.fn(),
  prepareTransactionRequest: vi.fn(),
  signTransaction: vi.fn(),
  sendRawTransaction: vi.fn(),
  simulateContract: vi.fn(),

  waitForTransactionReceipt: vi.fn(),
  getTransactionReceipt: vi.fn(),
  getBlockNumber: vi.fn(),
  getLogs: vi.fn(),
}));
const saved = vi.hoisted(() => new Map<string, string>());
const history = vi.hoisted(() => new Map<string, Set<string>>());
vi.mock("@/lib/redis", () => ({
  getRedis: () => ({
    get: async (key: string) => saved.get(key) ?? null,
    set: async (key: string, value: string) => { saved.set(key, value); return "OK"; },
    sadd: async (key: string, hash: string) => {
      if (!history.has(key)) history.set(key, new Set());
      history.get(key)!.add(hash);
    },
    smembers: async (key: string) => [...history.get(key) ?? []],
    eval: async (_: string, [key]: string[], [expected, next]: string[]) => {
      if ((saved.get(key) ?? "") !== expected) return 0;
      saved.set(key, next);
      return 1;
    },
  }),
}));
vi.mock("viem", async (original) => ({
  ...(await original<typeof import("viem")>()),
  createPublicClient: () => chain,
  createWalletClient: () => chain,
}));

import { ESCROW_V2_EVENT_REFUNDED, escrowV2Address, escrowV2TaskId, refundExpiredEscrowV2 } from "@/lib/escrow-v2";

const taskId = "local-refund-fixture";
const serialized = "0x11" as const;
const hash = keccak256(serialized);

beforeEach(() => {
  vi.resetAllMocks();
  saved.clear();
  history.clear();
  vi.stubEnv("ESCROW_V2_ENABLED", "1");
  vi.stubEnv("XMTP_WALLET_KEY", `0x${"12".repeat(32)}`);
  chain.readContract.mockResolvedValue({ status: 1, deadline: BigInt("1") });
  chain.prepareTransactionRequest.mockImplementation(async (request) => request);
  chain.signTransaction.mockResolvedValue(serialized);
  chain.sendRawTransaction.mockResolvedValue(hash);
  chain.simulateContract.mockResolvedValue({});
});

it.each(["reverted", "pending", "replaced", "missing event"])("keeps a %s refund unconfirmed", async (outcome) => {
  if (outcome === "pending") chain.waitForTransactionReceipt.mockRejectedValueOnce(new Error("Still pending"));
  else chain.waitForTransactionReceipt.mockResolvedValueOnce({
    transactionHash: outcome === "replaced" ? `0x${"44".repeat(32)}` : hash,
    status: outcome === "reverted" ? "reverted" : "success",
    logs: outcome === "missing event" ? [] : [{ address: escrowV2Address(), topics: [ESCROW_V2_EVENT_REFUNDED, escrowV2TaskId(taskId)] }],
  });
  expect(await refundExpiredEscrowV2(taskId, escrowV2Address())).toBeNull();
});

it("returns the original hash only after the matching refund event is confirmed", async () => {
  chain.waitForTransactionReceipt.mockResolvedValueOnce({
    transactionHash: hash, status: "success",
    logs: [{ address: escrowV2Address(), topics: [ESCROW_V2_EVENT_REFUNDED, escrowV2TaskId(taskId)] }],
  });
  expect(await refundExpiredEscrowV2(taskId, escrowV2Address())).toEqual({ txHash: hash });
  expect(chain.waitForTransactionReceipt).toHaveBeenCalledWith({ hash });
});

it("recovers a confirmed refund receipt when the preceding sweep missed it", async () => {
  const event = { address: escrowV2Address(), topics: [ESCROW_V2_EVENT_REFUNDED, escrowV2TaskId(taskId)], transactionHash: hash };
  chain.readContract.mockResolvedValueOnce({ status: 3, deadline: BigInt("1") });
  chain.getBlockNumber.mockResolvedValueOnce(BigInt("10000"));
  chain.getLogs.mockResolvedValueOnce([event]);
  chain.getTransactionReceipt.mockResolvedValueOnce({ status: "success", logs: [event] });
  expect(await refundExpiredEscrowV2(taskId, escrowV2Address())).toEqual({ txHash: hash });
  expect(chain.sendRawTransaction).not.toHaveBeenCalled();
});

it("uses the saved hash after a wait failure even when the refund event is outside the scan", async () => {
  const event = { address: escrowV2Address(), topics: [ESCROW_V2_EVENT_REFUNDED, escrowV2TaskId(taskId)] };
  chain.waitForTransactionReceipt.mockRejectedValueOnce(new Error("wait interrupted"));
  expect(await refundExpiredEscrowV2(taskId, escrowV2Address())).toBeNull();
  chain.readContract.mockResolvedValueOnce({ status: 3, deadline: BigInt("1") });
  chain.getTransactionReceipt.mockResolvedValueOnce({ status: "success", logs: [event] });
  expect(await refundExpiredEscrowV2(taskId, escrowV2Address())).toEqual({ txHash: hash });
  expect(chain.getLogs).not.toHaveBeenCalled();
  expect(chain.sendRawTransaction).toHaveBeenCalledTimes(1);
});

it("retries once when the exact saved refund is proven reverted", async () => {
  const address = escrowV2Address();
  const second = "0x22" as const;
  const replacement = keccak256(second);
  chain.waitForTransactionReceipt.mockResolvedValueOnce({ transactionHash: hash, status: "reverted", logs: [] });
  expect(await refundExpiredEscrowV2(taskId, address)).toBeNull();
  chain.getTransactionReceipt.mockResolvedValue({ transactionHash: hash, status: "reverted", logs: [] });
  chain.signTransaction.mockResolvedValueOnce(second);
  chain.waitForTransactionReceipt.mockResolvedValueOnce({
    transactionHash: replacement, status: "success",
    logs: [{ address, topics: [ESCROW_V2_EVENT_REFUNDED, escrowV2TaskId(taskId)] }],
  });
  expect(await refundExpiredEscrowV2(taskId, address)).toEqual({ txHash: replacement });
  expect(chain.sendRawTransaction).toHaveBeenCalledTimes(2);
});

it("leaves a failed preflight unsent so a later sweep can refund it", async () => {
  const address = escrowV2Address();
  chain.simulateContract.mockRejectedValueOnce(new Error("preflight unavailable"));
  expect(await refundExpiredEscrowV2(taskId, address)).toBeNull();
  expect(chain.sendRawTransaction).not.toHaveBeenCalled();
  chain.waitForTransactionReceipt.mockResolvedValueOnce({
    transactionHash: hash, status: "success",
    logs: [{ address, topics: [ESCROW_V2_EVENT_REFUNDED, escrowV2TaskId(taskId)] }],
  });
  expect(await refundExpiredEscrowV2(taskId, address)).toEqual({ txHash: hash });
});

it("recovers a proven FavourPots revert on the saved contract without paying twice", async () => {
  const { refundExpiredV4 } = await import("@/app/api/escrow-v2/v4");
  const { EVENT_FAVOUR_REFUNDED, favourIdFor } = await import("@/lib/favour-pots");
  const address = "0x1111111111111111111111111111111111111111";
  const poster = "0x2222222222222222222222222222222222222222";
  const task = { id: taskId, poster, escrowV2Version: 4, escrowV2Address: address } as unknown as import("@/lib/types").Task;
  const id = favourIdFor(poster, taskId);
  const second = "0x22" as const;
  const replacement = keccak256(second);
  chain.readContract.mockResolvedValue({ status: 1, deadline: BigInt("1"), amount: BigInt("1000000"), feeBps: 250 });
  chain.simulateContract.mockRejectedValueOnce(new Error("preflight unavailable"));
  expect(await refundExpiredV4(task)).toBeNull();
  expect(chain.sendRawTransaction).not.toHaveBeenCalled();
  chain.waitForTransactionReceipt.mockResolvedValueOnce({ transactionHash: hash, status: "reverted" });
  expect(await refundExpiredV4(task)).toBeNull();
  chain.signTransaction.mockResolvedValueOnce(second);
  const receipt = { status: "success", transactionHash: replacement, logs: [{ address, topics: [EVENT_FAVOUR_REFUNDED, id] }] };
  chain.waitForTransactionReceipt.mockResolvedValueOnce(receipt);
  chain.getTransactionReceipt.mockImplementation(async ({ hash: lookup }) => lookup === hash
    ? { transactionHash: hash, status: "reverted", logs: [] }
    : receipt);
  expect(await refundExpiredV4(task)).toEqual({ txHash: replacement });
  expect(await refundExpiredV4(task)).toEqual({ txHash: replacement });
  expect(chain.sendRawTransaction).toHaveBeenCalledTimes(2);
  const { FAVOUR_POTS_ABI } = await import("@/lib/favour-pots-v3");
  expect(chain.prepareTransactionRequest).toHaveBeenLastCalledWith({
    to: address, data: encodeFunctionData({ abi: FAVOUR_POTS_ABI, functionName: "refundFavour", args: [id] }),
  });
});


it.each(["pending", hash])("recovers a legacy refund marker without a receipt (%s)", async (marker) => {
  const address = escrowV2Address();
  const id = escrowV2TaskId(taskId);
  saved.set(`escrow-refund:${address.toLowerCase()}:${id.toLowerCase()}`, marker);
  chain.getTransactionReceipt.mockRejectedValue(new Error("Receipt unavailable"));
  chain.waitForTransactionReceipt.mockResolvedValue({
    status: "success", transactionHash: hash,
    logs: [{ address, topics: [ESCROW_V2_EVENT_REFUNDED, id] }],
  });
  expect(await refundExpiredEscrowV2(taskId, address)).toEqual({ txHash: hash });
});

it("keeps retrying after consecutive confirmed reverts", async () => {
  const address = escrowV2Address();
  const id = escrowV2TaskId(taskId);
  const second = "0x22" as const;
  const replacement = keccak256(second);
  const third = "0x33" as const;
  const confirmed = keccak256(third);
  chain.signTransaction.mockResolvedValueOnce(serialized).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
  const reverted = (txHash: string) => ({ status: "reverted", transactionHash: txHash, logs: [] });
  chain.waitForTransactionReceipt.mockResolvedValueOnce(reverted(hash)).mockResolvedValueOnce(reverted(replacement))
    .mockResolvedValueOnce({ status: "success", transactionHash: confirmed, logs: [{ address, topics: [ESCROW_V2_EVENT_REFUNDED, id] }] });
  chain.getTransactionReceipt.mockImplementation(async ({ hash: lookup }) => reverted(lookup));
  expect(await refundExpiredEscrowV2(taskId, address)).toBeNull();
  expect(await refundExpiredEscrowV2(taskId, address)).toBeNull();
  expect(await refundExpiredEscrowV2(taskId, address)).toEqual({ txHash: confirmed });
});

it("retains the refund identity if broadcasting is interrupted after the chain accepts it", async () => {
  const address = escrowV2Address();
  const id = escrowV2TaskId(taskId);
  chain.sendRawTransaction.mockRejectedValueOnce(new Error("Broadcast response lost"));
  await expect(refundExpiredEscrowV2(taskId, address)).rejects.toThrow("Broadcast response lost");
  expect(saved.get(`escrow-refund:${address.toLowerCase()}:${id.toLowerCase()}`)).toContain(hash);
});

it("finds a confirmed historical refund outside the recent scan", async () => {
  const address = escrowV2Address();
  const id = escrowV2TaskId(taskId);
  const event = { address, topics: [ESCROW_V2_EVENT_REFUNDED, id], transactionHash: hash };
  chain.readContract.mockResolvedValueOnce({ status: 3, deadline: BigInt(1) });
  chain.getBlockNumber.mockResolvedValue(BigInt(10_000));
  chain.getLogs.mockImplementation(async ({ toBlock }) => toBlock === BigInt(7_000) ? [event] : []);
  chain.getTransactionReceipt.mockResolvedValue({ status: "success", logs: [event] });
  expect(await refundExpiredEscrowV2(taskId, address)).toEqual({ txHash: hash });
  expect(chain.sendRawTransaction).not.toHaveBeenCalled();
});

it("book only: finds a refund that is on chain and never sends one", async () => {
  const address = escrowV2Address();
  expect(await refundExpiredEscrowV2(taskId, address, { bookOnly: true })).toBeNull();
  expect(chain.sendRawTransaction).not.toHaveBeenCalled();
  saved.clear();
  chain.readContract.mockResolvedValue({ status: 3, deadline: BigInt("1") });
  chain.getBlockNumber.mockResolvedValue(BigInt(50));
  const log = { transactionHash: hash, address, topics: [ESCROW_V2_EVENT_REFUNDED, escrowV2TaskId(taskId)] };
  chain.getLogs.mockResolvedValue([log]);
  chain.getTransactionReceipt.mockResolvedValue({ transactionHash: hash, status: "success", logs: [log] });
  expect(await refundExpiredEscrowV2(taskId, address, { bookOnly: true })).toEqual({ txHash: hash });
  expect(chain.sendRawTransaction).not.toHaveBeenCalled();
});
