/* eslint-disable @typescript-eslint/no-explicit-any -- same loose route fixture as verify-proof-credit-wiring.test.ts */
vi.mock("@/lib/proof-consent", () => ({ recordProofConsent: async () => true }));
import { describe, it, expect, beforeEach, vi } from "vitest";

// What a helper reads when the server payout pause holds their payment: plain
// words, never an error and never a false "paid". Same route fixture as
// verify-proof-credit-wiring.test.ts.

const notes: any[] = [];
const pause = vi.hoisted(() => ({ waiting: true }));
vi.mock("@/lib/server-payouts", () => ({ isPayoutWaiting: async () => pause.waiting, serverPayoutsOpen: async () => !pause.waiting }));
const recordCompletionCalls: any[] = [];
let storedTask: any = null;

vi.mock("@/lib/store", () => ({
  getTask: async () => storedTask,
  submitProof: async (_id: string, _n: any, _i: any, level: any) => ({ ...storedTask, claimantVerification: level }),
  completeTask: async () => storedTask,
  setAttestationHash: async () => {},
  setFollowUp: async () => {},
  spawnRecurringTask: async () => null,
  markSettled: async () => {},
  markSettlementPending: async () => {},
}));

vi.mock("@/lib/reputation", async (orig) => {
  const actual = await (orig() as Promise<any>);
  return {
    ...actual,
    recordCompletion: async (...args: any[]) => {
      recordCompletionCalls.push(args);
      return { address: args[0], tasksCompleted: 1, totalEarnedUsdc: 0, totalPointsEarned: 0, verificationLevel: "orb" };
    },
    recordFailure: async () => ({}),
    getReputation: async () => ({ address: "0x", tasksCompleted: 0, tasksFailed: 0, totalEarnedUsdc: 0, totalPointsEarned: 0, avgConfidence: 0, verificationLevel: "orb", lastActiveAt: new Date().toISOString(), currentStreak: 0, longestStreak: 0 }),
  };
});

// Verdict is forced to a clean pass so the credit path is reached.
vi.mock("@/lib/verify-proof", () => ({
  verifyProof: async () => ({ verdict: "pass", confidence: 0.95, reasoning: "ok" }),
  verifyProofConsensus: async () => ({ verdict: "pass", confidence: 0.95, reasoning: "ok", models: [] }),
  verifyProofStub: async () => ({ verdict: "pass", confidence: 0.95, reasoning: "ok" }),
}));

vi.mock("@/lib/redis", () => ({ getRedis: () => null }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ ok: true }), getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/verification-tier", () => ({ tierGateError: async () => null, getUserVerificationLevel: async () => "orb" }));
vi.mock("@/lib/seed-caps", () => ({ checkSeedCap: async () => ({ allowed: true }), recordSeededEarn: async () => {} }));
vi.mock("@/lib/campaign-unlock", () => ({ recordCampaignCompletion: async () => ({ counted: false, unlockTx: null }) }));
vi.mock("@/lib/proof-of-favour", () => ({ recordFavourAttempted: async () => {}, recordFavourCompleted: async () => {}, recordFavourFailed: async () => {}, completionPointsFor: () => 10, streakBonusFor: (streak: number) => streak }));
vi.mock("@/lib/escrow", () => ({ releaseEscrow: async () => null, resolveDon: async () => null }));
vi.mock("@/lib/xmtp", () => ({ postProofSubmitted: async () => {}, postVerificationResult: async () => {}, postFollowUpQuestion: async () => {}, postSettlementConfirmation: async () => {}, syncAndProcessMessages: async () => {} }));
vi.mock("@/lib/ai-chat", () => ({ generateFollowUpQuestion: async () => null }));
vi.mock("@/lib/notifications", () => ({ notifyProofSubmitted: async () => {}, notifyVerified: async () => {}, notifyFlagged: async () => {}, notifyPaymentReleased: async () => {} }));
vi.mock("@/lib/notifications-store", () => ({ addNotification: async (n: any) => { notes.push(n); } }));
vi.mock("@/lib/attestation", () => ({ postAttestation: async () => null }));
vi.mock("@/lib/webhooks", () => ({ fireWebhook: async () => {} }));
vi.mock("@/lib/sse", () => ({ broadcastEvent: () => {} }));
vi.mock("@/lib/image-upload", () => ({ uploadProofImage: async () => "https://example.test/p.jpg" }));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));
vi.mock("@/lib/referral", () => ({ recordReferralActivation: async () => {} }));

import { POST } from "@/app/api/verify-proof/route";
import { GET } from "@/app/api/tasks/[id]/route";
import { PAYOUT_WAITING_TEXT } from "@/lib/payout-waiting-text";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";

const CLAIMANT = "0xcccccccccccccccccccccccccccccccccccccccc";
const POSTER = "0x2222222222222222222222222222222222222222";
const REAL_TX = `0x${"a".repeat(64)}`;

function task(over: Record<string, any> = {}) {
  return {
    id: "t1", poster: POSTER, claimant: null, category: "social",
    description: "Post about FAVOUR in your own words", location: "Anywhere",
    lat: null, lng: null, bountyUsdc: 10, deadline: new Date(Date.now() + 86400000).toISOString(),
    status: "open", proofImageUrl: null, proofImages: null, proofNote: null,
    verificationResult: null, attestationTxHash: null, agent: null, aiFollowUp: null,
    recurring: null, callbackUrl: null, onChainId: null, escrowTxHash: null,
    claimCode: null, taskType: "standard", rewardType: "points", donOnChainId: null,
    donStakeTxHash: null, claimantVerification: null, requiresClaim: false,
    pendingRelease: false, maxCompletions: 500, completionCount: 0,
    createdAt: new Date().toISOString(), ...over,
  };
}

// Carries the submitter's session cookie. verify-proof proves the session owner
// before it writes points (2026-09-20), so an anonymous request is refused at 403
// and never reaches the credit path these tests pin.
const req = (body: any) =>
  new Request("http://localhost/api/verify-proof", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `${SESSION_COOKIE}=${issueSessionToken(String(body.submitter), Date.now())}`,
    },
    body: JSON.stringify({ proofConsent: true, ...body }),
  }) as any;

const submit = () => POST(req({ taskId: "t1", submitter: CLAIMANT, proofNote: "https://x.com/me/status/1 — posted it" }));

beforeEach(() => {
  // A key must exist or no cookie can be minted and every case below would be
  // refused by the session gate before reaching the credit path.
  process.env.SESSION_SECRET = "test-secret";
  recordCompletionCalls.length = 0;
  notes.length = 0;
  storedTask = null;
  // The route picks its verifier from env at REQUEST time:
  //   useRealVerification = !!ANTHROPIC_API_KEY && withinLimit
  //   useConsensus        = useRealVerification && !!OPENROUTER_API_KEY && moneyAtStake
  // With neither key it takes the safe-mode branch and FLAGS, so the credit path
  // is never reached and every case here would pass vacuously. Set one key (and
  // clear the other) so the mocked single-model verifier returns the clean pass.
  process.env.ANTHROPIC_API_KEY = "test-key";
  delete process.env.OPENROUTER_API_KEY;
});

const toHelper = () => notes.filter((n) => n.userId === CLAIMANT);

it("a paused payment tells the helper it is waiting, and nothing says paid or needs review", async () => {
  pause.waiting = true;
  storedTask = task({ rewardType: "usdc", bountyUsdc: 2, onChainId: 7, escrowTxHash: REAL_TX, claimant: CLAIMANT, status: "claimed" });
  const res = await submit();
  const body = await res.json();
  expect([res.status, body.payoutWaiting, body.settlementNeedsReview, body.escrowReleaseTxHash]).toEqual([200, true, false, null]);
  expect(toHelper().map((n) => n.body)).toEqual(["Your proof was accepted.", PAYOUT_WAITING_TEXT]);
  expect(notes.some((n) => n.type === "payment_released" || /review/i.test(n.title))).toBe(false);
});

it("a payment that failed for another reason still goes to review", async () => {
  pause.waiting = false;
  storedTask = task({ rewardType: "usdc", bountyUsdc: 2, onChainId: 7, escrowTxHash: REAL_TX, claimant: CLAIMANT, status: "claimed" });
  const body = await (await submit()).json();
  expect([body.payoutWaiting, body.settlementNeedsReview]).toEqual([false, true]);
});

it("the favour page says it to the helper only", async () => {
  pause.waiting = true;
  storedTask = task({ rewardType: "usdc", bountyUsdc: 2, onChainId: 7, claimant: CLAIMANT, status: "completed", pendingRelease: true });
  const read = async (as: string) => {
    const { NextRequest } = await import("next/server");
    const res = await GET(new NextRequest("http://localhost/x", { headers: { cookie: `${SESSION_COOKIE}=${issueSessionToken(as, Date.now())}` } }), { params: Promise.resolve({ id: "t1" }) });
    return (await res.json()).task.payoutWaiting;
  };
  expect([await read(CLAIMANT), await read(POSTER)]).toEqual([true, undefined]);
});
