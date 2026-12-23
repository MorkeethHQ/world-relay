import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { GET } from "@/app/api/cron/reconcile-settlements/route";

const fixtures = vi.hoisted(() => ({
  bound: vi.fn(async () => Response.json({ released: true })),
  pots: vi.fn(async () => Response.json({ released: true })),
  legacy: vi.fn(),
  bet: vi.fn(async () => "0xbet"),
  waitingRelease: vi.fn(async () => true),
  pause: { open: false, only: "" },
  unresolved: vi.fn(async () => Response.json({ released: false }, { status: 409 })),
}));
const approvals = { claimId: "claim", proofSubmissionId: "proof", recipient: "fixture" };
const task = { rewardType: "usdc-v2", escrowTxHash: "fixture-fund", escrowV2Address: "0x" + "12".repeat(20), onChainId: null, paymentClaim: approvals };
vi.mock("@/lib/store", () => ({
  listTasks: async () => [
    { ...task, id: "bound", escrowV2Version: 3 },
    { ...task, id: "pots", escrowV2Version: 4 },
    { ...task, id: "historical", escrowV2Version: 3, paymentClaim: null, status: "completed" },
    { ...task, id: "already-paid", escrowV2Version: 3, settlementTx: "confirmed" },
  ],
}));
vi.mock("@/app/api/escrow-v2/reconcile-release", () => ({ reconcileBoundRelease: (row: { id: string }) => row.id === "historical" ? fixtures.unresolved() : fixtures.bound() }));
vi.mock("@/app/api/escrow-v2/v4", () => ({
  isV4Task: (row: { escrowV2Version: number }) => row.escrowV2Version === 4,
  reconcileV4Release: fixtures.pots,
  payWaitingRelease: fixtures.waitingRelease,
}));
vi.mock("@/lib/server-payouts", () => ({
  serverPayoutsOpen: async () => fixtures.pause.open,
  openedPayment: async () => fixtures.pause.only || null,
  waitingPayouts: async () => ({ "pots:held": { proofSubmissionId: "proof" }, "don:4": { verified: true }, "escrow:9": {} }),
}));
vi.mock("@/lib/campaign-unlock", () => ({ retryPendingUnlocks: async () => ({ retried: 0, settled: 0 }) }));
vi.mock("@/lib/escrow", () => ({ releaseEscrow: fixtures.legacy, resolveDon: fixtures.bet }));

it("reconciles outstanding confirmations on both rails without starting another transfer", async () => {
  vi.stubEnv("CRON_SECRET", "fixture-cron");
  try {
    const response = await GET(new NextRequest("https://example.test/api/cron/reconcile-settlements", {
      headers: { authorization: "Bearer fixture-cron" },
    }));
    const body = await response.json();
    expect(body.settledTaskIds.sort()).toEqual(["bound", "pots"]);
    expect(body.stillPendingTaskIds).toContain("historical");
    expect(fixtures.bound).toHaveBeenCalledTimes(1);
    expect(fixtures.pots).toHaveBeenCalledTimes(1);
    expect(fixtures.legacy).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("sends waiting bets and operator releases only while payouts are open, and always lists them", async () => {
  vi.stubEnv("CRON_SECRET", "fixture-cron");
  const run = async () => (await GET(new NextRequest("https://example.test/x", { headers: { authorization: "Bearer fixture-cron" } }))).json();
  try {
    const paused = await run();
    expect([paused.payoutsOpen, paused.waiting]).toEqual([false, ["pots:held", "don:4", "escrow:9"]]);
    expect(fixtures.waitingRelease).not.toHaveBeenCalled();
    expect(fixtures.bet).not.toHaveBeenCalled();
    fixtures.pause.only = "don:4"; // open for one: the other entry keeps waiting
    expect((await run()).payoutsOpen).toBe(false);
    expect([fixtures.waitingRelease.mock.calls, fixtures.bet.mock.calls]).toEqual([[], [[4, true]]]);
    fixtures.pause.only = ""; fixtures.bet.mockClear();
    fixtures.pause.open = true;
    await run();
    expect(fixtures.waitingRelease.mock.calls).toEqual([["held", "proof"]]);
    expect(fixtures.bet.mock.calls).toEqual([[4, true]]);
  } finally { fixtures.pause.open = false; fixtures.pause.only = ""; vi.unstubAllEnvs(); }
});
