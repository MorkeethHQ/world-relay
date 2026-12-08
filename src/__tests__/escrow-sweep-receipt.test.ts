import { beforeEach, expect, it, vi } from "vitest";

const chain = vi.hoisted(() => ({
  readContract: vi.fn(),
  writeContract: vi.fn(),
  simulateContract: vi.fn(),

  waitForTransactionReceipt: vi.fn(),
  getTransactionReceipt: vi.fn(),
  getBlockNumber: vi.fn(),
  getLogs: vi.fn(),
}));
const saved = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/redis", () => ({
  getRedis: () => ({
    get: async (key: string) => saved.get(key) ?? null,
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
const hash = `0x${"11".repeat(32)}`;

beforeEach(() => {
  vi.resetAllMocks();
  saved.clear();
  vi.stubEnv("ESCROW_V2_ENABLED", "1");
  vi.stubEnv("XMTP_WALLET_KEY", `0x${"12".repeat(32)}`);
  chain.readContract.mockResolvedValue({ status: 1, deadline: BigInt("1") });
  chain.writeContract.mockResolvedValue(hash);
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
  expect(chain.writeContract).not.toHaveBeenCalled();
});

it("uses the saved hash after a wait failure even when the refund event is outside the scan", async () => {
  const event = { address: escrowV2Address(), topics: [ESCROW_V2_EVENT_REFUNDED, escrowV2TaskId(taskId)] };
  chain.waitForTransactionReceipt.mockRejectedValueOnce(new Error("wait interrupted"));
  expect(await refundExpiredEscrowV2(taskId, escrowV2Address())).toBeNull();
  chain.readContract.mockResolvedValueOnce({ status: 3, deadline: BigInt("1") });
  chain.getTransactionReceipt.mockResolvedValueOnce({ status: "success", logs: [event] });
  expect(await refundExpiredEscrowV2(taskId, escrowV2Address())).toEqual({ txHash: hash });
  expect(chain.getLogs).not.toHaveBeenCalled();
  expect(chain.writeContract).toHaveBeenCalledTimes(1);
});

it("retries once when the exact saved refund is proven reverted", async () => {
  const address = escrowV2Address();
  const replacement = `0x${"22".repeat(32)}`;
  chain.waitForTransactionReceipt.mockResolvedValueOnce({ transactionHash: hash, status: "reverted", logs: [] });
  expect(await refundExpiredEscrowV2(taskId, address)).toBeNull();
  chain.getTransactionReceipt.mockResolvedValue({ transactionHash: hash, status: "reverted", logs: [] });
  chain.writeContract.mockResolvedValueOnce(replacement);
  chain.waitForTransactionReceipt.mockResolvedValueOnce({
    transactionHash: replacement, status: "success",
    logs: [{ address, topics: [ESCROW_V2_EVENT_REFUNDED, escrowV2TaskId(taskId)] }],
  });
  expect(await refundExpiredEscrowV2(taskId, address)).toEqual({ txHash: replacement });
  expect(chain.writeContract).toHaveBeenCalledTimes(2);
});

it("leaves a failed preflight unsent so a later sweep can refund it", async () => {
  const address = escrowV2Address();
  chain.simulateContract.mockRejectedValueOnce(new Error("preflight unavailable"));
  expect(await refundExpiredEscrowV2(taskId, address)).toBeNull();
  expect(chain.writeContract).not.toHaveBeenCalled();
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
  const replacement = `0x${"22".repeat(32)}`;
  chain.readContract.mockResolvedValue({ status: 1, deadline: BigInt("1"), amount: BigInt("1000000"), feeBps: 250 });
  chain.simulateContract.mockRejectedValueOnce(new Error("preflight unavailable"));
  expect(await refundExpiredV4(task)).toBeNull();
  expect(chain.writeContract).not.toHaveBeenCalled();
  chain.waitForTransactionReceipt.mockResolvedValueOnce({ transactionHash: hash, status: "reverted" });
  expect(await refundExpiredV4(task)).toBeNull();
  chain.writeContract.mockResolvedValueOnce(replacement);
  const receipt = { status: "success", transactionHash: replacement, logs: [{ address, topics: [EVENT_FAVOUR_REFUNDED, id] }] };
  chain.waitForTransactionReceipt.mockResolvedValueOnce(receipt);
  chain.getTransactionReceipt.mockImplementation(async ({ hash: lookup }) => lookup === hash
    ? { transactionHash: hash, status: "reverted", logs: [] }
    : receipt);
  expect(await refundExpiredV4(task)).toEqual({ txHash: replacement });
  expect(await refundExpiredV4(task)).toEqual({ txHash: replacement });
  expect(chain.writeContract).toHaveBeenCalledTimes(2);
  expect(chain.writeContract).toHaveBeenLastCalledWith(expect.objectContaining({ address, args: [id] }));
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
  const replacement = `0x${"22".repeat(32)}`;
  const confirmed = `0x${"33".repeat(32)}`;
  chain.writeContract.mockResolvedValueOnce(hash).mockResolvedValueOnce(replacement).mockResolvedValueOnce(confirmed);
  const reverted = (txHash: string) => ({ status: "reverted", transactionHash: txHash, logs: [] });
  chain.waitForTransactionReceipt.mockResolvedValueOnce(reverted(hash)).mockResolvedValueOnce(reverted(replacement))
    .mockResolvedValueOnce({ status: "success", transactionHash: confirmed, logs: [{ address, topics: [ESCROW_V2_EVENT_REFUNDED, id] }] });
  chain.getTransactionReceipt.mockImplementation(async ({ hash: lookup }) => reverted(lookup));
  expect(await refundExpiredEscrowV2(taskId, address)).toBeNull();
  expect(await refundExpiredEscrowV2(taskId, address)).toBeNull();
  expect(await refundExpiredEscrowV2(taskId, address)).toEqual({ txHash: confirmed });
});
