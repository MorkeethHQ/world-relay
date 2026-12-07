import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Task } from "@/lib/types";


// In-memory Redis: enough surface for campaign-unlock (get/set/incr/decr/sadd/srem/smembers/del).
const mockStore = new Map<string, unknown>();
const mockSets = new Map<string, Set<string>>();

vi.mock("@/lib/redis", () => ({
  getRedis: () => ({
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string, opts?: { nx?: boolean }) => {
      if (opts?.nx && mockStore.has(key)) return null;
      mockStore.set(key, value);
      return "OK";
    },
    incr: async (key: string) => {
      const next = Number(mockStore.get(key) || 0) + 1;
      mockStore.set(key, next);
      return next;
    },
    decr: async (key: string) => {
      const next = Number(mockStore.get(key) || 0) - 1;
      mockStore.set(key, next);
      return next;
    },
    del: async (key: string) => { mockStore.delete(key); return 1; },
    sadd: async (key: string, member: string) => {
      const s = mockSets.get(key) || new Set<string>();
      const added = s.has(member) ? 0 : 1;
      s.add(member); mockSets.set(key, s); return added;
    },
    srem: async (key: string, member: string) => {
      mockSets.get(key)?.delete(member); return 1;
    },
    smembers: async (key: string) => [...(mockSets.get(key) || [])],
    scard: async (key: string) => (mockSets.get(key) || new Set()).size,
  }),
}));

// No signer and no writer switch: these tests cover counting only. Payout
// behaviour runs against real Redis in campaign-unlock-safe-parts.real-redis.test.ts.
vi.mock("@/lib/escrow", () => ({
  getPayoutClients: () => null,
  USDC_ADDRESS: "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1",
}));

import { recordCampaignCompletion, getUnlockProgress } from "@/lib/campaign-unlock";
import { getCampaign } from "@/lib/campaigns";

const CAMPAIGN_ID = "say-it-out-loud";
const UNLOCK = getCampaign(CAMPAIGN_ID)!.unlock!;
const WALLET = "0x" + "a".repeat(40);

let seq = 0;
function cleanTask(overrides: Partial<Task> = {}): Task {
  seq++;
  return {
    id: `t${seq}`,
    poster: "agent:relay",
    claimant: WALLET,
    category: "social",
    campaignId: CAMPAIGN_ID,
    description: `post ${seq}`,
    location: "Anywhere",
    lat: null,
    lng: null,
    bountyUsdc: 10,
    deadline: new Date(Date.now() + 86400000).toISOString(),
    status: "completed",
    proofImageUrl: null,
    proofImages: null,
    proofNote: null,
    verificationResult: { verdict: "pass", reasoning: "ok", confidence: 0.95 },
    attestationTxHash: null,
    agent: null,
    aiFollowUp: null,
    recurring: null,
    callbackUrl: null,
    onChainId: null,
    escrowTxHash: null,
    claimCode: null,
    taskType: "standard",
    rewardType: "points",
    donOnChainId: null,
    donStakeTxHash: null,
    claimantVerification: "orb",
    requiresClaim: false,
    pendingRelease: false,
    maxCompletions: 1000,
    completionCount: 1,
    createdAt: new Date().toISOString(),
    ...overrides,
  } as Task;
}

beforeEach(() => {
  mockStore.clear();
  mockSets.clear();
});

describe("clean gate", () => {
  it("non-Orb completions never count", async () => {
    for (const level of ["device", "wallet", null] as const) {
      const r = await recordCampaignCompletion(cleanTask({ claimantVerification: level }));
      expect(r.counted).toBe(false);
    }
    const p = await getUnlockProgress(CAMPAIGN_ID, WALLET);
    expect(p!.progress).toBe(0);
  });

  it("flagged verdicts never count", async () => {
    const r = await recordCampaignCompletion(
      cleanTask({ verificationResult: { verdict: "flag", reasoning: "sus", confidence: 0.7 } })
    );
    expect(r.counted).toBe(false);
  });

  it("non-campaign and non-wallet claimants never count", async () => {
    expect((await recordCampaignCompletion(cleanTask({ campaignId: undefined }))).counted).toBe(false);
    expect((await recordCampaignCompletion(cleanTask({ claimant: "dev_alice" }))).counted).toBe(false);
  });
});

describe("progress", () => {
  // Progress now counts in one gated Lua write. This store has no eval, so
  // the write fails: this only proves a store error counts nothing and writes
  // no payout state. The pause itself is tested against real Redis (C1, G10),
  // and the cap is U6 in campaign-unlock-safe-parts.real-redis.test.ts.
  it("a store error at the progress write counts nothing and writes no payout state", async () => {
    for (let i = 0; i < UNLOCK.unlockThreshold; i++) {
      const r = await recordCampaignCompletion(cleanTask());
      expect(r).toEqual({ counted: false, unlockTx: null });
    }
    expect([...mockStore.keys()]).toEqual([]);
    expect([...mockSets.keys()].every((k) => k.includes(":progress:"))).toBe(true);
  });
});
