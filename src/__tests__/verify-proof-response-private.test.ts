vi.mock("@/lib/proof-consent", () => ({ recordProofConsent: async () => true }));
import { describe, it, expect, beforeEach, vi } from "vitest";

// FAVOUR11 cold review, finding 7 (8 Dec 2026). verify-proof answered with the
// raw stored task. Reproduced on test data: a stranger's failed proof came back
// with callbackUrl, claimCode, the poster's full wallet and the exact lat. The
// answer is now the same allow list every other route uses (toApiTask), seen by
// the session's wallet. A restricted favour also needs its claim code on a direct
// proof, as /claim already demands.

const POSTER = "0x2222222222222222222222222222222222222222";
const HELPER = "0xcccccccccccccccccccccccccccccccccccccccc";
const verdict = vi.hoisted(() => ({ v: "fail" as "pass" | "fail" }));
let storedTask: any = null;

vi.mock("@/lib/store", () => ({
  getTask: async () => (storedTask ? structuredClone(storedTask) : null),
  submitProof: async (_id: string, img: any, note: any, _i: any, submitter: string, level: any) => {
    storedTask = { ...storedTask, status: "claimed", claimant: submitter, claimantVerification: level, proofNote: note, proofImageUrl: img };
    return { ...storedTask, proofSubmissionId: "ps-1" };
  },
  completeTask: async (_id: string, result: { verdict: string }) => {
    if (result.verdict === "fail") storedTask = { ...storedTask, status: "open", claimant: null, proofNote: null };
    else storedTask = { ...storedTask, status: "completed", verificationResult: result };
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
  recordCompletion: async () => ({}),
  recordFailure: async () => ({}),
  getReputation: async () => ({ address: "0x", tasksCompleted: 0, tasksFailed: 0, totalEarnedUsdc: 0, totalPointsEarned: 0, avgConfidence: 0, verificationLevel: "orb", lastActiveAt: new Date().toISOString(), currentStreak: 0, longestStreak: 0 }),
}));
vi.mock("@/lib/verify-proof", () => {
  const r = async () => ({ verdict: verdict.v, confidence: 0.95, reasoning: "checked" });
  return { verifyProof: r, verifyProofConsensus: async () => ({ ...(await r()), models: [] }), verifyProofStub: r };
});
vi.mock("@/lib/redis", () => ({ getRedis: () => null }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ ok: true }), getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/verification-tier", () => ({ tierGateError: async () => null, getUserVerificationLevel: async () => "orb" }));
vi.mock("@/lib/seed-caps", () => ({ checkSeedCap: async () => ({ allowed: true }), recordSeededEarn: async () => {} }));
vi.mock("@/lib/campaign-unlock", () => ({ recordCampaignCompletion: async () => ({ counted: false, unlockTx: null }) }));
vi.mock("@/lib/proof-of-favour", () => ({ recordFavourAttempted: async () => {}, recordFavourCompleted: async () => {}, recordFavourFailed: async () => {}, completionPointsFor: () => 10, streakBonusFor: (s: number) => s }));
vi.mock("@/lib/completions", () => ({ buildContribution: (c: any) => c, checkCompletedTask: async () => false, claimCompletionSlot: async () => "claimed", recordTaskCompletion: async () => {} }));
vi.mock("@/lib/escrow", () => ({ releaseEscrow: async () => null, resolveDon: async () => null }));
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

const submit = (extra: Record<string, unknown> = {}) =>
  POST(new Request("http://localhost/api/verify-proof", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${issueSessionToken(HELPER, Date.now())}` },
    body: JSON.stringify({ proofConsent: true, taskId: "t1", submitter: HELPER, proofNote: "the shelf is full", ...extra }),
  }) as any);

function seed(over: Record<string, unknown> = {}) {
  storedTask = {
    id: "t1", poster: POSTER, claimant: null, category: "social",
    description: "Check the shelf at the corner shop", location: "Paris",
    lat: 48.856613, lng: 2.352222, bountyUsdc: 10, deadline: new Date(Date.now() + 86400000).toISOString(),
    status: "open", proofImageUrl: null, proofImages: null, proofNote: null,
    verificationResult: null, attestationTxHash: null, agent: null, aiFollowUp: null,
    recurring: null, callbackUrl: "https://poster.example/hook?secret=abc", onChainId: null, escrowTxHash: null,
    claimCode: null, taskType: "standard", rewardType: "points", donOnChainId: null,
    donStakeTxHash: null, claimantVerification: null, requiresClaim: false,
    pendingRelease: false, maxCompletions: 1, completionCount: 0,
    createdAt: new Date().toISOString(), ...over,
  };
}

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret";
  process.env.ANTHROPIC_API_KEY = "test-key";
  delete process.env.OPENROUTER_API_KEY;
  verdict.v = "fail";
});

describe("verify-proof answers with the public task view, never the stored row", () => {
  it("a failed proof by a stranger: no callback URL, no claim code, no poster wallet, no exact spot", async () => {
    seed();
    const res = await submit();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.verification.verdict).toBe("fail");
    const text = JSON.stringify(body.task);
    expect(body.task).not.toHaveProperty("callbackUrl");
    expect(body.task).not.toHaveProperty("claimCode");
    expect(text).not.toContain(POSTER);
    expect(body.task.lat).not.toBe(48.856613);
  });

  it("a passed proof: the helper is a party, but the callback URL and claim code stay private", async () => {
    verdict.v = "pass";
    seed();
    const body = await (await submit()).json();
    expect(body.verification.verdict).toBe("pass");
    expect(body.task.isClaimant).toBe(true);
    expect(body.task).not.toHaveProperty("callbackUrl");
    expect(body.task).not.toHaveProperty("claimCode");
  });

  it("a restricted favour refuses a direct proof without its claim code, and stores nothing", async () => {
    seed({ claimCode: "OPEN-SESAME" });
    const res = await submit();
    expect(res.status).toBe(403);
    expect(storedTask.claimant).toBeNull();
    expect(storedTask.proofNote).toBeNull();
  });

  it("a restricted favour takes a direct proof with the right claim code", async () => {
    seed({ claimCode: "OPEN-SESAME" });
    const res = await submit({ claimCode: "OPEN-SESAME" });
    expect(res.status).toBe(200);
  });
});
