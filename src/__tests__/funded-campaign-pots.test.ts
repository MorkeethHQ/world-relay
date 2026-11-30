import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";

const pots = vi.hoisted(() => new Map<bigint, Record<string, unknown>>());
vi.mock("@/lib/rate-limit", () => ({
  rateLimit: async () => ({ ok: true }), getClientIp: () => "127.0.0.1",
}));
vi.mock("@/lib/favour-pots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/favour-pots")>();
  return {
    ...actual, getCampaignRecord: async (id: bigint) => pots.get(id) ?? null,
    feesAccrued: async () => BigInt(0), currentFeeBps: async () => 250,
  };
});

import { POST } from "@/app/api/admin/pots/route";

afterEach(() => { vi.unstubAllEnvs(); pots.clear(); });

it("reads each funded campaign with its own balance, cap and status even with older intake selected", async () => {
  // Arithmetic from the 30 Nov public read, with no wallet, secret, RPC or external service.
  vi.stubEnv("ADMIN_SECRET", "local-test-only");
  vi.stubEnv("FAVOUR_RAIL", "v2");
  for (const id of [1, 2, 3, 4]) {
    pots.set(BigInt(id), {
      balance: BigInt(2_500_000), cap: BigInt(923_076), totalFunded: BigInt(2_500_000),
      feeBps: 250, closed: false, frozen: false,
    });
  }
  for (const id of [1, 2, 3, 4]) {
    const response = await POST(new NextRequest("http://127.0.0.1/api/admin/pots", {
      method: "POST", body: JSON.stringify({ action: "status", campaignId: id }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      campaignId: String(id), balanceUsd: "2.50", capUsd: "0.923076", totalFundedUsd: "2.50",
      feeBps: 250, closed: false, frozen: false,
    });
  }
});
