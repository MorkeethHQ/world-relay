import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { GET } from "@/app/api/cron/reconcile-settlements/route";

const fixtures = vi.hoisted(() => ({
  bound: vi.fn(async () => Response.json({ released: true })),
  pots: vi.fn(async () => Response.json({ released: true })),
  legacy: vi.fn(),
}));
const approvals = { claimId: "claim", proofSubmissionId: "proof", recipient: "fixture" };
const task = { rewardType: "usdc-v2", escrowTxHash: "fixture-fund", escrowV2Address: "0x" + "12".repeat(20), onChainId: null, paymentClaim: approvals };
vi.mock("@/lib/store", () => ({
  listTasks: async () => [
    { ...task, id: "bound", escrowV2Version: 3 },
    { ...task, id: "pots", escrowV2Version: 4 },
    { ...task, id: "already-paid", escrowV2Version: 3, settlementTx: "confirmed" },
  ],
}));
vi.mock("@/app/api/escrow-v2/reconcile-release", () => ({ reconcileBoundRelease: fixtures.bound }));
vi.mock("@/app/api/escrow-v2/v4", () => ({
  isV4Task: (row: { escrowV2Version: number }) => row.escrowV2Version === 4,
  reconcileV4Release: fixtures.pots,
}));
vi.mock("@/lib/campaign-unlock", () => ({ retryPendingUnlocks: async () => ({ retried: 0, settled: 0 }) }));
vi.mock("@/lib/escrow", () => ({ releaseEscrow: fixtures.legacy }));

it("reconciles outstanding confirmations on both rails without starting another transfer", async () => {
  vi.stubEnv("CRON_SECRET", "fixture-cron");
  try {
    const response = await GET(new NextRequest("https://example.test/api/cron/reconcile-settlements", {
      headers: { authorization: "Bearer fixture-cron" },
    }));
    expect((await response.json()).settledTaskIds.sort()).toEqual(["bound", "pots"]);
    expect(fixtures.bound).toHaveBeenCalledTimes(1);
    expect(fixtures.pots).toHaveBeenCalledTimes(1);
    expect(fixtures.legacy).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
