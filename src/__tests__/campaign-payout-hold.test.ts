import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ signer: vi.fn(), data: new Map<string, unknown>() }));
vi.mock("@/lib/redis", () => ({
  getRedis: () => ({
    get: async (key: string) => fake.data.get(key) ?? null,
    set: async (key: string, value: unknown) => { fake.data.set(key, value); return "OK"; },
    sadd: async () => 1, srem: async () => 1, scard: async () => 1, incr: async () => 1, del: async () => 1,
    smembers: async () => ["say-it-out-loud|0x" + "ab".repeat(20)],
  }),
}));
vi.mock("@/lib/escrow", () => ({
  USDC_ADDRESS: "0x" + "11".repeat(20),
  getPayoutClients: () => ({
    wallet: { client: { writeContract: fake.signer } },
    pub: { waitForTransactionReceipt: async () => ({ status: "success" }) },
  }),
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ ok: true }), getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/favour-pots", async (original) => ({
  ...(await original<typeof import("@/lib/favour-pots")>()),
  getCampaignRecord: async () => ({ balance: BigInt(2_500_000), cap: BigInt(923_076), feeBps: 250 }),
  serverPayFromPot: fake.signer,
  withdrawFeesBestEffort: async () => null,
}));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));

import { POST } from "@/app/api/admin/pots/route";
import { retryPendingUnlocks, recordCampaignCompletion, tryUnlockPayout } from "@/lib/campaign-unlock";
import type { Task } from "@/lib/types";

const wallet = ("0x" + "ab".repeat(20)) as `0x${string}`;

it("keeps even an authorized operator's campaign payout on hold", async () => {
  vi.stubEnv("ADMIN_SECRET", "isolated-fixture");
  fake.signer.mockResolvedValue("fixture-hash");
  const response = await POST(new NextRequest("http://localhost/api/admin/pots", {
    method: "POST",
    body: JSON.stringify({ action: "pay", secret: "isolated-fixture", campaignId: 1, recipient: wallet, favour: "fixture", amountUsd: 0.1 }),
  }));
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: expect.stringMatching(/on hold/i) });
  expect(fake.signer).not.toHaveBeenCalled();
});

it("holds new sends through the unlock helper, proof completion and retry job entry point", async () => {
  fake.signer.mockClear();
  fake.data.clear();
  const campaignId = "say-it-out-loud";
  expect(await tryUnlockPayout(campaignId, wallet)).toBeNull();
  const task = { id: "local-proof", campaignId, claimant: wallet, claimantVerification: "orb", verificationResult: { verdict: "pass" } } as Task;
  expect((await recordCampaignCompletion(task)).unlockTx).toBeNull();
  expect((await retryPendingUnlocks()).settled).toBe(0);
  expect(fake.signer).not.toHaveBeenCalled();
});
