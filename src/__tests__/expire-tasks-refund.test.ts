import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  task: {} as Record<string, unknown>,
  stored: {} as Record<string, unknown>,
  list: vi.fn(),
  markRefund: vi.fn(),
  expire: vi.fn(),
  resolve: vi.fn(),
  parked: "",
}));
vi.mock("@/lib/store", () => ({
  listTasks: state.list,
  markEscrowV2Refunded: state.markRefund,
  expireOpenTask: state.expire,
}));
vi.mock("@/lib/redis", () => ({
  getRedis: () => ({
    set: async (_: string, row: string) => { state.stored = JSON.parse(row); },
    hget: async (_: string, ref: string) => (ref === state.parked ? "{}" : null),
    hdel: async () => 0,
  }),
}));
vi.mock("@/app/api/escrow-v2/v4", () => ({ refundExpiredV4: async (_: unknown, o?: { bookOnly?: boolean }) => (o?.bookOnly ? null : { txHash: "confirmed-mock" }) }));
vi.mock("@/lib/escrow", () => ({ refundEscrow: vi.fn() }));
vi.mock("@/lib/sse", () => ({ broadcastEvent: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ notifyClaimReminder: vi.fn() }));
vi.mock("@/lib/notifications-store", () => ({ addNotification: vi.fn(async () => {}) }));
vi.mock("@/lib/xmtp", () => ({ postToThread: vi.fn() }));

vi.mock("@/lib/escrow-funding-target", () => ({ resolveFundingTarget: state.resolve }));
vi.mock("@/lib/favour-pots", async (original) => ({
  ...await original<typeof import("@/lib/favour-pots")>(),
  getFavourRecord: async () => ({ funder: state.task.poster, amount: BigInt(5_000_000), token: "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1", status: 1 }),
}));

import { GET } from "@/app/api/cron/expire-tasks/route";

it("keeps the confirmed refund when an old open task is also a candidate for archive", async () => {
  vi.stubEnv("CRON_SECRET", "local-cron-fixture");
  state.task = {
    id: "fixture", status: "open", rewardType: "usdc-v2", escrowTxHash: "funded",
    escrowV2Version: 4, escrowV2Address: "0x" + "01".repeat(20), createdAt: "2020-01-01T00:00:00Z", deadline: "2020-01-03T00:00:00Z",
    claimant: null, description: "Local fixture", onChainId: null,
  };
  state.stored = { ...state.task };
  state.list.mockResolvedValueOnce([{ ...state.task }]);
  state.markRefund.mockImplementation(async () => {
    state.stored = { ...state.stored, escrowV2RefundTx: "confirmed-mock", status: "expired" };
    return state.stored;
  });
  state.expire.mockResolvedValue(false);
  const response = await GET(new NextRequest("http://localhost/api/cron/expire-tasks", {
    headers: { authorization: "Bearer local-cron-fixture" },
  }));
  expect(response.status).toBe(200);
  expect(state.stored).toMatchObject({ status: "expired", escrowV2RefundTx: "confirmed-mock" });
  expect((await response.json()).escrowV2Swept).toEqual(["fixture"]);
});

it("does not sweep a payment the payout pause holds back to the poster", async () => {
  vi.stubEnv("CRON_SECRET", "local-cron-fixture");
  state.parked = "pots:fixture";
  state.markRefund.mockClear();
  state.list.mockResolvedValueOnce([{ ...state.task, status: "completed" }]);
  try {
    const response = await GET(new NextRequest("http://localhost/api/cron/expire-tasks", { headers: { authorization: "Bearer local-cron-fixture" } }));
    expect((await response.json()).escrowV2Swept).toEqual([]);
    expect(state.markRefund).not.toHaveBeenCalled();
  } finally { state.parked = ""; }
});

it("reports task index failure as a failed sweep", async () => {
  vi.stubEnv("CRON_SECRET", "local-cron-fixture");
  state.list.mockRejectedValueOnce(new Error("Index unavailable"));
  const response = await GET(new NextRequest("http://localhost/api/cron/expire-tasks", {
    headers: { authorization: "Bearer local-cron-fixture" },
  }));
  expect(response.status).toBe(503);
  expect(state.list).toHaveBeenLastCalledWith({ strict: true });
});

it("sweeps a discoverable expired deposit that was never booked", async () => {
  vi.stubEnv("CRON_SECRET", "local-cron-fixture");
  const task = { ...state.task, poster: "0x" + "02".repeat(20), bountyUsdc: 5, escrowTxHash: null, escrowV2Address: null, escrowV2Version: null };
  state.task = task;
  state.list.mockResolvedValueOnce([task]);
  state.resolve.mockResolvedValueOnce({ ...task, escrowV2Address: "0x" + "03".repeat(20), escrowV2Version: 4 });
  const response = await GET(new NextRequest("http://localhost/api/cron/expire-tasks", {
    headers: { authorization: "Bearer local-cron-fixture" },
  }));
  expect((await response.json()).escrowV2Swept).toEqual(["fixture"]);
});
