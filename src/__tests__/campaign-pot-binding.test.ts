import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({
  current: "0x" + "99".repeat(20),
  original: "0x26B4be6eC3Cf71CAA60a7272b9D54dca92D5FA8A",
  read: vi.fn(async () => ({
    balance: BigInt("2500000"), cap: BigInt("923076"), totalFunded: BigInt("2500000"), feeBps: 250, closed: false, frozen: false,
  })),
}));
vi.mock("@/lib/favour-pots", async (original) => ({
  ...await original<typeof import("@/lib/favour-pots")>(),
  favourPotsAddress: () => mocked.current,
  getCampaignRecord: mocked.read,
  feesAccrued: async () => BigInt("0"),
  currentFeeBps: async () => 250,
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ ok: true }), getClientIp: () => "127.0.0.1" }));
import { POST } from "@/app/api/admin/pots/route";

const request = (body: object) => POST(new NextRequest("http://localhost/api/admin/pots", {
  method: "POST", body: JSON.stringify(body),
}));

it("reads the existing campaign from its original contract even after the configured address changes", async () => {
  vi.stubEnv("ADMIN_SECRET", "local-test");
  const response = await request({ action: "status", campaignId: "1" });
  expect(await response.json()).toMatchObject({ contract: mocked.original, balanceUsd: "2.50" });
  expect(mocked.read).toHaveBeenCalledWith(BigInt("1"), mocked.original);
});

it("targets the same pot contract in the contribution and Permit2 payload", async () => {
  const response = await request({ action: "prepare-fund", campaignId: "1", amountUsd: 1 });
  expect(response.status).toBe(200);
  const { payload } = await response.json();
  expect(payload.transactions[1].to).toBe(mocked.original);
  expect(payload.transactions[0].data.toLowerCase()).toContain(mocked.original.slice(2).toLowerCase());
});

it("holds an unqualified pot number outside the legacy inventory", async () => {
  expect((await request({ action: "status", campaignId: "5" })).status).toBe(409);
  const qualified = await request({ action: "status", campaignId: "5", contract: mocked.current });
  expect(await qualified.json()).toMatchObject({ contract: mocked.current });
});
