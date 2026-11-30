import { beforeEach, expect, it, vi } from "vitest";

const chain = vi.hoisted(() => ({
  readContract: vi.fn(),
  writeContract: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
  getTransactionReceipt: vi.fn(),
  getBlockNumber: vi.fn(),
  getLogs: vi.fn(),
}));
const saved = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/redis", () => ({
  getRedis: () => ({
    get: async (key: string) => saved.get(key) ?? null,
    set: async (key: string, value: string, options?: { nx?: boolean }) => {
      if (options?.nx && saved.has(key)) return null;
      saved.set(key, value);
      return "OK";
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
  vi.clearAllMocks();
  saved.clear();
  vi.stubEnv("ESCROW_V2_ENABLED", "1");
  vi.stubEnv("XMTP_WALLET_KEY", `0x${"12".repeat(32)}`);
  chain.readContract.mockResolvedValue({ status: 1, deadline: BigInt("1") });
  chain.writeContract.mockResolvedValue(hash);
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
