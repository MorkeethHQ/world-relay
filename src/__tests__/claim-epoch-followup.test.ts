vi.mock("@/lib/proof-consent", () => ({ recordProofConsent: async () => true }));
import { describe, it, expect, beforeEach, vi } from "vitest";

// FAVOUR14, finding 5 (8 Dec 2026). A delayed AI follow-up was posted to the
// thread even when the store refused it as stale, so the next helper could
// read a question about the previous helper's proof. Now the question is
// posted only when the store accepted it, under the claim it is about.

vi.mock("@/lib/funded-pots", () => ({ bookedPotsDepositStatus: async () => "funded" }));
const POSTER = "0x2222222222222222222222222222222222222222";
const HELPER = "0xcccccccccccccccccccccccccccccccccccccccc";
const OTHER = "0xdddddddddddddddddddddddddddddddddddddddd";
const h = vi.hoisted(() => ({ verdict: "flag", proofRefused: false, verdictRefused: false, completeCalls: [] as unknown[], credits: 0, attestations: 0, uploaded: 0, posted: [] as unknown[][], takeOver: false, broadcasts: [] as string[], boundTo: "", proofOpts: [] as unknown[] }));
let storedTask: any = null;

vi.mock("@/lib/store", () => ({
  getTask: async () => (storedTask ? structuredClone(storedTask) : null),
  submitProof: async (_id: string, img: any, note: any, _i: any, submitter: string, _l: any, opts?: unknown) => {
    h.proofOpts.push(opts);
    if (h.proofRefused) return null;
    storedTask = { ...storedTask, status: "claimed", claimant: submitter, proofNote: note, proofImageUrl: img, proofSubmissionId: "ps-1", claimId: "c-ana" };
    return structuredClone(storedTask);
  },
  completeTask: async (_id: string, result: { verdict: string }, checked?: unknown) => {
    h.completeCalls.push(checked);
    if (h.verdictRefused) return null;
    storedTask = { ...storedTask, status: result.verdict === "pass" ? "completed" : result.verdict === "flag" ? "claimed" : "open", verificationResult: result };
    return storedTask;
  },
  setAttestationHash: async () => {},
  setFollowUp: async (_id: string, q: string, _c: number, about?: any) => (storedTask.status === "claimed" && storedTask.proofSubmissionId === (about?.proofSubmissionId ?? about) ? (storedTask = { ...storedTask, aiFollowUp: { question: q, status: "pending" } }) : null),
  spawnRecurringTask: async () => null,
  markSettled: async () => {},
  markSettlementPending: async () => { storedTask.pendingRelease = true; return storedTask; },
  releaseUncheckedProof: async () => storedTask,
}));
vi.mock("@/lib/reputation", async (orig) => ({
  ...(await (orig() as Promise<any>)),
  recordCompletion: async () => { h.credits++; return {}; },
  recordFailure: async () => ({}),
  getReputation: async () => ({ address: "0x", tasksCompleted: 0, tasksFailed: 0, totalEarnedUsdc: 0, totalPointsEarned: 0, avgConfidence: 0, verificationLevel: "orb", lastActiveAt: new Date().toISOString(), currentStreak: 0, longestStreak: 0 }),
}));
vi.mock("@/lib/verify-proof", () => {
  const r = async () => ({ verdict: h.verdict, confidence: 0.7, reasoning: "unsure" });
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
vi.mock("@/lib/xmtp", () => ({ postProofSubmitted: async () => {}, postVerificationResult: async () => {}, postFollowUpQuestion: async (...a: unknown[]) => { h.posted.push(a); }, postSettlementConfirmation: async () => {}, syncAndProcessMessages: async () => {} }));
vi.mock("@/lib/ai-chat", () => ({ generateFollowUpQuestion: async () => {
  // The model is slow. Meanwhile the poster declines and Ben takes the favour.
  if (h.takeOver) storedTask = { ...storedTask, claimant: OTHER, proofSubmissionId: "ps-ben", claimId: "c-ben", verificationResult: null };
  return "TEST DATA which shelf?";
} }));
vi.mock("@/lib/notifications", () => ({ notifyProofSubmitted: async () => {}, notifyVerified: async () => {}, notifyFlagged: async () => {}, notifyPaymentReleased: async () => {} }));
vi.mock("@/lib/notifications-store", () => ({ addNotification: async () => {} }));
vi.mock("@/lib/attestation", () => ({ postAttestation: async () => { h.attestations++; return null; } }));
vi.mock("@/lib/webhooks", () => ({ fireWebhook: async () => {} }));
vi.mock("@/lib/sse", () => ({ broadcastEvent: (e: string) => { h.broadcasts.push(e); } }));
vi.mock("@/lib/escrow-v2", async (orig) => ({ ...(await (orig() as Promise<any>)), getEscrowV2Record: async () => ({ status: 1, recipient: h.boundTo }) }));
vi.mock("@/lib/image-upload", () => ({ uploadProofImage: async () => { h.uploaded++; return "https://example.test/p.jpg"; } }));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));
vi.mock("@/lib/company-review", () => ({
  getCompanyCompletion: async () => null,
  recordCompanyEvidence: async () => { throw new Error("Company points writer refuses escrow"); },
}));
vi.mock("@/lib/referral", () => ({ recordReferralActivation: async () => {} }));

import { POST } from "@/app/api/verify-proof/route";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";

const submit = (extra: object = {}) =>
  POST(new Request("http://localhost/api/verify-proof", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${issueSessionToken(HELPER, Date.now())}` },
    body: JSON.stringify({ proofConsent: true, taskId: "t1", submitter: HELPER, proofNote: "the shelf is full", ...extra }),
  }) as any);

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret";
  process.env.ANTHROPIC_API_KEY = "test-key";
  delete process.env.OPENROUTER_API_KEY;
  h.verdict = "flag"; h.proofRefused = false; h.posted = []; h.takeOver = false; h.broadcasts = []; h.boundTo = ""; h.proofOpts = []; h.verdictRefused = false; h.completeCalls = []; h.credits = 0; h.attestations = 0; h.uploaded = 0;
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


describe("a delayed AI follow-up reaches only the claim it is about", () => {
  it("the question is posted when the store accepted it, tagged with Ana's claim", async () => {
    const res = await submit();
    expect(res.status).toBe(200);
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]).toContain("c-ana");
  });
  it("concurrency: Ben took over while the model was writing, so nothing is posted", async () => {
    h.takeOver = true;
    await submit();
    expect(h.posted).toHaveLength(0);
    expect(storedTask.aiFollowUp).toBeFalsy();
  });
});

describe("FAVOUR14 round 1: the direct proof path", () => {
  it("finding 6: a private Welcome instance is never broadcast to the live feed", async () => {
    storedTask.welcomeFor = HELPER.toLowerCase();
    await submit();
    expect(h.broadcasts).toEqual([]);
  });
  it("finding 7: an open restricted favour needs its claim code, through /claim", async () => {
    storedTask.claimCode = "TESTCODE";
    const res = await submit();
    expect(res.status).toBe(403);
    expect((await res.json()).requiresCode).toBe(true);
    expect(h.proofOpts).toHaveLength(0);
  });
  it("finding 7: the right code still goes through", async () => {
    storedTask.claimCode = "TESTCODE";
    const res = await POST(new Request("http://localhost/api/verify-proof", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${issueSessionToken(HELPER, Date.now())}` },
      body: JSON.stringify({ proofConsent: true, taskId: "t1", submitter: HELPER, proofNote: "the shelf is full", claimCode: "TESTCODE" }),
    }) as any);
    expect(res.status).toBe(200);
  });
  it("finding 10: the wallet a reopened bound escrow pays may send a direct proof; another may not", async () => {
    Object.assign(storedTask, { rewardType: "usdc-v2", escrowTxHash: "0x" + "ab".repeat(32), escrowV2Address: "0x" + "cd".repeat(20), escrowV2Version: 3 });
    h.boundTo = OTHER;
    expect((await submit()).status).toBe(409);
    h.boundTo = HELPER;
    await submit();
    expect(h.proofOpts.at(-1)).toMatchObject({
      boundPayee: HELPER, claimId: null, status: "open",
      previousProof: { claimant: null, proofSubmissionId: null },
      funding: { escrowV2Version: 3, escrowTxHash: storedTask.escrowTxHash },
    });
  });
});


it("a funded paid project review reaches payment and History with no points", async () => {
  Object.assign(storedTask, {
    claimant: HELPER, status: "claimed", companyCampaignId: "test-project",
    rewardType: "usdc-v2", escrowTxHash: "0x" + "ab".repeat(32),
    escrowV2Address: "0x" + "cd".repeat(20), escrowV2Version: 4,
  });
  h.verdict = "pass";
  const res = await submit();
  expect(res.status).toBe(200);
  expect(storedTask).toMatchObject({ status: "completed", pendingRelease: true });
  expect(h.credits).toBe(1); // History only.
});


it("refuses a claimed proof when the bound deposit pays another wallet", async () => {
  Object.assign(storedTask, {
    claimant: HELPER, status: "claimed", rewardType: "usdc-v2", escrowTxHash: "0x" + "ab".repeat(32),
    escrowV2Address: "0x" + "cd".repeat(20), escrowV2Version: 3,
  });
  h.boundTo = OTHER;
  expect((await submit()).status).toBe(409);
  expect(h.proofOpts).toHaveLength(0);
});

it.each([{ welcomeFor: HELPER }, { hiddenAt: "2026-12-08T19:00:00Z" }])(
  "keeps private proof media, events and attestations out of public services", async (visibility) => {
    Object.assign(storedTask, visibility, { claimant: HELPER, status: "claimed" });
    expect((await submit({ proofImages: ["/9j/AAAA"] })).status).toBe(200);
    expect(h.uploaded).toBe(0);
    expect(h.attestations).toBe(0);
    expect(h.broadcasts).toEqual([]);
  },
);
