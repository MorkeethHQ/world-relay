vi.mock("@/lib/proof-consent", () => ({ recordProofConsent: async () => true }));
import { describe, it, expect, beforeEach, vi } from "vitest";

// FAVOUR11 cold review, finding 9 (8 Dec 2026). A Welcome pass marks the
// favour complete and takes the person's completion slot BEFORE the points
// writers run. The points lock fails closed ("points system busy"), and that
// throw aborted the request: no History row, an error on screen, and a retry
// refused as already done. Now a points failure still writes the History row,
// claims no points it did not save, and lists the pass as owed.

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
const { points, history, owed, busy } = vi.hoisted(() => {
  const points = { busy: false };
  const busy = async () => { if (points.busy) throw new Error("points system busy, please retry"); };
  return { points, history: [] as any[], owed: [] as any[], busy };
});
vi.mock("@/lib/proof-of-favour", () => ({ recordFavourAttempted: busy, recordFavourCompleted: busy, recordFavourFailed: async () => {}, completionPointsFor: () => 10, streakBonusFor: (s: number) => s }));
vi.mock("@/lib/completions", () => ({ buildContribution: (c: any) => c, checkCompletedTask: async () => false, claimCompletionSlot: async () => "claimed", recordTaskCompletion: async (w: string, c: any) => { history.push({ w, ...c }); } }));
vi.mock("@/lib/points-owed", () => ({ recordPointsOwed: async (e: any) => { owed.push(e); return true; } }));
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
  verdict.v = "pass";
  points.busy = false;
  history.length = 0;
  owed.length = 0;
});

describe("a passed Welcome favour reaches History even when the points lock is busy", () => {
  const welcome = () => seed({ welcomeFor: HELPER, welcomeSourceId: "welcome-src-1", campaignId: "welcome", bountyUsdc: 6 });

  it("points busy: 200, History row written, no points claimed, the pass is listed as owed", async () => {
    welcome();
    points.busy = true;
    const res = await submit();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.verification.verdict).toBe("pass");
    expect(body.pointsAwarded).toBeNull();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ w: HELPER, taskId: "t1", points: 0 });
    expect(owed).toEqual([expect.objectContaining({ wallet: HELPER, taskId: "t1" })]);
  });

  it("points written: the History row carries them and nothing is owed", async () => {
    welcome();
    const body = await (await submit()).json();
    expect(body.pointsAwarded).toBe(10);
    expect(history[0]).toMatchObject({ points: 10 });
    expect(owed).toHaveLength(0);
  });
});
