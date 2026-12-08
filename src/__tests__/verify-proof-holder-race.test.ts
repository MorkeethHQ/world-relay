vi.mock("@/lib/proof-consent", () => ({ recordProofConsent: async () => true }));
import { describe, it, expect, beforeEach, vi } from "vitest";

// FAVOUR12 round 2, finding 1 (8 Dec 2026). verify-proof ignored a refused
// proof (submitProof returned null) and a refused verdict, and went on to
// check, credit and release against whoever the store held. Now each refusal
// stops the request with 409 before any credit or payment.

const POSTER = "0x2222222222222222222222222222222222222222";
const HELPER = "0xcccccccccccccccccccccccccccccccccccccccc";
const h = vi.hoisted(() => ({ proofRefused: false, verdictRefused: false, completeCalls: [] as unknown[], credits: 0 }));
let storedTask: any = null;

vi.mock("@/lib/store", () => ({
  getTask: async () => (storedTask ? structuredClone(storedTask) : null),
  submitProof: async (_id: string, img: any, note: any, _i: any, submitter: string) => {
    if (h.proofRefused) return null;
    storedTask = { ...storedTask, status: "claimed", claimant: submitter, proofNote: note, proofImageUrl: img, proofSubmissionId: "ps-1" };
    return structuredClone(storedTask);
  },
  completeTask: async (_id: string, result: { verdict: string }, checked?: unknown) => {
    h.completeCalls.push(checked);
    if (h.verdictRefused) return null;
    storedTask = { ...storedTask, status: result.verdict === "pass" ? "completed" : "open" };
    return storedTask;
  },
  setAttestationHash: async () => {},
  setFollowUp: async () => {},
  spawnRecurringTask: async () => null,
  markSettled: async () => {},
  markSettlementPending: async () => {},
  releaseUncheckedProof: async () => storedTask,
}));
vi.mock("@/lib/reputation", async (orig) => ({
  ...(await (orig() as Promise<any>)),
  recordCompletion: async () => { h.credits++; return {}; },
  recordFailure: async () => ({}),
  getReputation: async () => ({ address: "0x", tasksCompleted: 0, tasksFailed: 0, totalEarnedUsdc: 0, totalPointsEarned: 0, avgConfidence: 0, verificationLevel: "orb", lastActiveAt: new Date().toISOString(), currentStreak: 0, longestStreak: 0 }),
}));
vi.mock("@/lib/verify-proof", () => {
  const r = async () => ({ verdict: "pass", confidence: 0.95, reasoning: "checked" });
  return { verifyProof: r, verifyProofConsensus: async () => ({ ...(await r()), models: [] }), verifyProofStub: r };
});
vi.mock("@/lib/redis", () => ({ getRedis: () => null }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ ok: true }), getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/verification-tier", () => ({ tierGateError: async () => null, getUserVerificationLevel: async () => "orb" }));
vi.mock("@/lib/seed-caps", () => ({ checkSeedCap: async () => ({ allowed: true }), recordSeededEarn: async () => {} }));
vi.mock("@/lib/campaign-unlock", () => ({ recordCampaignCompletion: async () => ({ counted: false, unlockTx: null }) }));
vi.mock("@/lib/proof-of-favour", () => ({ recordFavourAttempted: async () => {}, recordFavourCompleted: async () => { h.credits++; }, recordFavourFailed: async () => {}, completionPointsFor: () => 10, streakBonusFor: (s: number) => s }));
vi.mock("@/lib/completions", () => ({ buildContribution: (c: any) => c, checkCompletedTask: async () => false, claimCompletionSlot: async () => "claimed", recordTaskCompletion: async () => { h.credits++; } }));
vi.mock("@/lib/escrow", () => ({ releaseEscrow: async () => { h.credits++; return null; }, resolveDon: async () => null }));
vi.mock("@/lib/xmtp", () => ({ postProofSubmitted: async () => {}, postVerificationResult: async () => {}, postFollowUpQuestion: async () => {}, postSettlementConfirmation: async () => {}, syncAndProcessMessages: async () => {} }));
vi.mock("@/lib/ai-chat", () => ({ generateFollowUpQuestion: async () => null }));
vi.mock("@/lib/notifications", () => ({ notifyProofSubmitted: async () => {}, notifyVerified: async () => {}, notifyFlagged: async () => {}, notifyPaymentReleased: async () => {} }));
vi.mock("@/lib/notifications-store", () => ({ addNotification: async () => {} }));
vi.mock("@/lib/attestation", () => ({ postAttestation: async () => null }));
vi.mock("@/lib/webhooks", () => ({ fireWebhook: async () => {} }));
vi.mock("@/lib/sse", () => ({ broadcastEvent: () => {} }));
vi.mock("@/lib/image-upload", () => ({ uploadProofImage: async () => "https://example.test/p.jpg" }));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));
vi.mock("@/lib/referral", () => ({ recordReferralActivation: async () => {} }));

import { POST } from "@/app/api/verify-proof/route";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";

const submit = () =>
  POST(new Request("http://localhost/api/verify-proof", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${issueSessionToken(HELPER, Date.now())}` },
    body: JSON.stringify({ proofConsent: true, taskId: "t1", submitter: HELPER, proofNote: "the shelf is full" }),
  }) as any);

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret";
  process.env.ANTHROPIC_API_KEY = "test-key";
  delete process.env.OPENROUTER_API_KEY;
  h.proofRefused = false; h.verdictRefused = false; h.completeCalls = []; h.credits = 0;
  storedTask = {
    id: "t1", poster: POSTER, claimant: null, category: "social", description: "Check the shelf", location: "Paris",
    lat: null, lng: null, bountyUsdc: 10, deadline: new Date(Date.now() + 86400000).toISOString(), status: "open",
    proofImageUrl: null, proofImages: null, proofNote: null, verificationResult: null, attestationTxHash: null,
    agent: null, aiFollowUp: null, recurring: null, callbackUrl: null, onChainId: null, escrowTxHash: null,
    claimCode: null, taskType: "standard", rewardType: "points", donOnChainId: null, donStakeTxHash: null,
    claimantVerification: null, requiresClaim: false, pendingRelease: false, maxCompletions: 1, completionCount: 0,
    createdAt: new Date().toISOString(),
  };
});

describe("verify-proof stops when the store refuses the proof or the verdict", () => {
  it("a refused proof: 409, no check applied, no credit", async () => {
    h.proofRefused = true;
    const res = await submit();
    expect(res.status).toBe(409);
    expect(h.completeCalls).toHaveLength(0);
    expect(h.credits).toBe(0);
  });
  it("the verdict names the proof it checked, and a refused verdict credits nothing", async () => {
    h.verdictRefused = true;
    const res = await submit();
    expect(res.status).toBe(409);
    expect(h.completeCalls).toEqual([{ claimant: HELPER, claimId: null, proofSubmissionId: "ps-1" }]);
    expect(h.credits).toBe(0);
  });
  it("the normal pass still goes through", async () => {
    const res = await submit();
    expect(res.status).toBe(200);
    expect((await res.json()).verification.verdict).toBe("pass");
  });
});
