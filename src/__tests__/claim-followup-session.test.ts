import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createMemoryRedis } from "./helpers/memory-redis";

// Two write routes the 2026-10-13 route audit found open. TEST DATA throughout.
//
// POST /api/tasks/[id]/claim ran the session gate only for a company task; on
// every other task body.claimant went straight to claimTask and to
// recordFavourClaimed (points). POST /api/tasks/[id]/followup read no identity
// at all: anyone who knew a task id could re-run the AI follow-up on another
// person's proof, and a pass ends in points, reputation and an escrow release.
// Both mutations must use the unconditional owner gate; the global switch is
// deliberately off in production and must not make follow-up anonymous.

const mem = vi.hoisted(() => ({ current: null as ReturnType<typeof import("./helpers/memory-redis").createMemoryRedis> | null }));
const ai = vi.hoisted(() => ({ followUpCalls: 0 }));
const effects = vi.hoisted(() => ({ reputation: 0, escrow: 0, broadcasts: [] as string[] }));

vi.mock("@/lib/redis", () => ({ getRedis: () => mem.current!.client }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ ok: true }), getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/verification-tier", () => ({ tierGateError: async () => null, getUserVerificationLevel: async () => "orb" }));
vi.mock("@/lib/escrow", () => ({ releaseEscrow: vi.fn(async () => { effects.escrow += 1; return null; }), resolveDon: vi.fn(async () => null) }));
vi.mock("@/lib/reputation", () => ({ recordCompletion: async () => { effects.reputation += 1; }, recordFailure: async () => {} }));
vi.mock("@/lib/xmtp", () => ({
  postClaimNotification: async () => {}, postClaimBriefing: async () => {}, syncAndProcessMessages: async () => {},
  postReEvaluationResult: async () => {},
}));
vi.mock("@/lib/ai-chat", () => ({
  generateClaimBriefing: async () => null,
  evaluateFollowUp: async () => { ai.followUpCalls += 1; return { verdict: "pass", confidence: 0.9, reasoning: "TEST DATA" }; },
}));
vi.mock("@/lib/notifications", () => ({ notifyTaskClaimed: async () => {}, notifyVerified: async () => {}, notifyFlagged: async () => {} }));
vi.mock("@/lib/notifications-store", () => ({ addNotification: async () => {} }));
vi.mock("@/lib/attestation", () => ({ postAttestation: async () => null }));
vi.mock("@/lib/webhooks", () => ({ fireWebhook: async () => {} }));
vi.mock("@/lib/sse", () => ({ broadcastEvent: (name: string) => effects.broadcasts.push(name) }));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {}, trackVisitor: async () => {} }));
vi.mock("@/lib/seed-caps", () => ({ checkSeedCap: async () => ({ allowed: true }), recordSeededEarn: async () => {} }));
vi.mock("@/lib/contribution-responses", () => ({ campaignIntakePaused: async () => false }));

import { POST as claimRoute } from "@/app/api/tasks/[id]/claim/route";
import { POST as followupRoute } from "@/app/api/tasks/[id]/followup/route";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";
import { createTask, getTask } from "@/lib/store";
import { addMessage, claimTag } from "@/lib/messages";

const POSTER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CLAIMANT = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const STRANGER = "0x1111111111111111111111111111111111111111";

function cookie(addr: string) {
  return { cookie: `${SESSION_COOKIE}=${issueSessionToken(addr, Date.now())}` };
}
const claim = (id: string, body: unknown, as?: string) =>
  claimRoute(new Request(`http://localhost/api/tasks/${id}/claim`, {
    method: "POST", headers: { "content-type": "application/json", ...(as ? cookie(as) : {}) }, body: JSON.stringify(body),
  }) as any, { params: Promise.resolve({ id }) });
const followup = (id: string, as?: string) =>
  followupRoute(new Request(`http://localhost/api/tasks/${id}/followup`, {
    method: "POST", headers: { "content-type": "application/json", ...(as ? cookie(as) : {}) }, body: "{}",
  }) as any, { params: Promise.resolve({ id }) });

async function openPointsTask() {
  return createTask({
    poster: POSTER, category: "custom", description: "TEST DATA: a points favour", location: "Anywhere",
    lat: null, lng: null, bountyUsdc: 2, deadlineHours: 24, onChainId: null, escrowTxHash: null,
    taskType: "standard", rewardType: "points", donOnChainId: null, maxCompletions: 1,
  } as any);
}

const ENV_ENFORCE = process.env.SESSION_ENFORCE;
const ENV_SECRET = process.env.SESSION_SECRET;
beforeEach(() => {
  mem.current = createMemoryRedis();
  process.env.SESSION_SECRET = "test-secret";
  process.env.SESSION_ENFORCE = "true";
  ai.followUpCalls = 0;
  effects.reputation = 0;
  effects.escrow = 0;
  effects.broadcasts = [];
});
afterEach(() => {
  if (ENV_ENFORCE === undefined) delete process.env.SESSION_ENFORCE;
  else process.env.SESSION_ENFORCE = ENV_ENFORCE;
  if (ENV_SECRET === undefined) delete process.env.SESSION_SECRET;
  else process.env.SESSION_SECRET = ENV_SECRET;
});

describe("POST /api/tasks/[id]/claim on an ordinary task", () => {
  it("refuses a body claimant with no session and does not claim", async () => {
    const t = await openPointsTask();
    expect((await claim(t.id, { claimant: CLAIMANT })).status).toBe(403);
    expect((await getTask(t.id))!.status).toBe("open");
  });

  it("refuses a session for a different wallet", async () => {
    const t = await openPointsTask();
    expect((await claim(t.id, { claimant: CLAIMANT }, STRANGER)).status).toBe(403);
    expect((await getTask(t.id))!.claimant).toBeNull();
  });

  it("lets the wallet that holds the session claim", async () => {
    const t = await openPointsTask();
    const res = await claim(t.id, { claimant: CLAIMANT }, CLAIMANT);
    expect(res.status).toBe(200);
    expect((await getTask(t.id))!.claimant).toBe(CLAIMANT);
  });

  it("refuses an anonymous points claim even while the session switch is off", async () => {
    delete process.env.SESSION_ENFORCE;
    const t = await openPointsTask();
    const res = await claim(t.id, { claimant: CLAIMANT });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("reauth_required");
    expect((await getTask(t.id))!.status).toBe("open");
  });
});

describe("POST /api/tasks/[id]/followup", () => {
  async function pendingFollowUp(funded = false) {
    const t = await openPointsTask();
    await claim(t.id, { claimant: CLAIMANT }, CLAIMANT);
    const stored = (await getTask(t.id))!;
    stored.proofImageUrl = "data:image/jpeg;base64,AAAA";
    stored.proofImages = [stored.proofImageUrl];
    stored.proofSubmissionId = "ps-test";
    stored.aiFollowUp = { question: "TEST DATA: which door?", status: "pending", initialConfidence: 0.4 } as any;
    if (funded) stored.onChainId = 9;
    await mem.current!.client.set(`task:${t.id}`, JSON.stringify(stored));
    await addMessage(t.id, "relay-bot", "AI FOLLOW-UP: TEST DATA: which door?", claimTag(stored), stored.proofSubmissionId);
    await addMessage(t.id, CLAIMANT, "the blue one", claimTag(stored));
    return t.id;
  }

  it("a legacy reply without a visible current question cannot trigger a verdict", async () => {
    const id = await pendingFollowUp();
    const stored = (await getTask(id))!;
    stored.claimId = null;
    await mem.current!.client.set(`task:${id}`, JSON.stringify(stored));
    await addMessage(id, "relay-bot", "Earlier private helper question", null);
    await addMessage(id, CLAIMANT, "the current answer", claimTag(stored));
    expect((await followup(id, CLAIMANT)).status).toBe(409);
    expect(ai.followUpCalls).toBe(0);
  });

  it("applies a private Welcome follow-up without publishing a feed event", async () => {
    const id = await pendingFollowUp();
    const stored = (await getTask(id))!;
    stored.welcomeFor = CLAIMANT;
    await mem.current!.client.set(`task:${id}`, JSON.stringify(stored));
    expect((await followup(id, CLAIMANT)).status).toBe(200);
    expect((await getTask(id))?.verificationResult?.verdict).toBe("pass");
    expect(effects.broadcasts).not.toContain("task:verified");
  });

  it("refuses an anonymous caller with the global switch off before any credit or release", async () => {
    delete process.env.SESSION_ENFORCE;
    const id = await pendingFollowUp(true);
    const response = await followup(id);
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("reauth_required");
    expect(ai.followUpCalls).toBe(0);
    expect(effects.reputation).toBe(0);
    expect(effects.escrow).toBe(0);
    expect((await getTask(id))!.status).toBe("claimed");
  });

  it("refuses a different wallet and the poster while the switch is off", async () => {
    delete process.env.SESSION_ENFORCE;
    const id = await pendingFollowUp(true);
    expect((await followup(id, STRANGER)).status).toBe(403);
    expect((await followup(id, POSTER)).status).toBe(403);
    expect(ai.followUpCalls).toBe(0);
    expect(effects.reputation).toBe(0);
    expect(effects.escrow).toBe(0);
  });

  it("runs for the signed claimant while the switch is off", async () => {
    delete process.env.SESSION_ENFORCE;
    const id = await pendingFollowUp(true);
    const res = await followup(id, CLAIMANT);
    expect(res.status).toBe(200);
    expect(ai.followUpCalls).toBe(1);
    expect(effects.reputation).toBe(1);
    expect(effects.escrow).toBe(1); // substituted effect; no payment was made
  });

  // FAVOUR14 round 1, finding 14. The route looked for marker words the posted
  // question never contains, so bot lines alone passed as the helper's reply.
  it("a paid project follow-up marks payment pending without awarding points or releasing escrow", async () => {
    const id = await pendingFollowUp();
    const stored = (await getTask(id))!;
    Object.assign(stored, { rewardType: "usdc-v2", companyCampaignId: "test-project", escrowV2Version: 4, escrowTxHash: "fixture" });
    await mem.current!.client.set(`task:${id}`, JSON.stringify(stored));
    expect((await followup(id, CLAIMANT)).status).toBe(200);
    expect(await getTask(id)).toMatchObject({ status: "completed", pendingRelease: true });
    expect(effects.reputation).toBe(0);
    expect(effects.escrow).toBe(0);
  });

  it("bot lines after the question are not a reply: nothing is evaluated or paid", async () => {
    const id = await pendingFollowUp(true);
    const stored = (await getTask(id))!;
    await mem.current!.client.del(`msgs:${id}`);
    await addMessage(id, "relay-bot", "Confidence 70% need more info. TEST DATA: which door? Reply here.", claimTag(stored), stored.proofSubmissionId);
    await addMessage(id, "relay-bot", "TEST DATA: a bot note", claimTag(stored));
    const res = await followup(id, CLAIMANT);
    expect(res.status).toBe(400);
    expect(ai.followUpCalls).toBe(0);
    expect(effects.escrow).toBe(0);
  });
});

// FAVOUR12 round 2, finding 5 (8 Dec 2026). Both routes answered the helper
// with the stored row: the poster's callbackUrl (and any secret in it) and the
// claim code. They now answer with the allow list, like every other task route.
describe("claim and follow-up answer with the public task view", () => {
  const HOOK = "https://poster.example/hook?secret=TESTDATA";
  async function privateRow() {
    const t = await openPointsTask();
    const stored = (await getTask(t.id))!;
    stored.callbackUrl = HOOK;
    stored.claimCode = "TESTCODE";
    await mem.current!.client.set(`task:${t.id}`, JSON.stringify(stored));
    return t.id;
  }
  it("the claim reply has no callback URL and no claim code", async () => {
    const id = await privateRow();
    const res = await claim(id, { claimant: CLAIMANT, claimCode: "TESTCODE" }, CLAIMANT);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.task.isClaimant).toBe(true);
    expect(JSON.stringify(body)).not.toContain("TESTDATA");
    expect(JSON.stringify(body)).not.toContain("TESTCODE");
  });
  it("the follow-up reply has no callback URL and no claim code", async () => {
    const id = await privateRow();
    await claim(id, { claimant: CLAIMANT, claimCode: "TESTCODE" }, CLAIMANT);
    const stored = (await getTask(id))!;
    stored.proofImageUrl = "data:image/jpeg;base64,AAAA";
    stored.proofImages = [stored.proofImageUrl];
    stored.proofSubmissionId = "ps-test";
    stored.aiFollowUp = { question: "TEST DATA: which door?", status: "pending", initialConfidence: 0.4 } as any;
    await mem.current!.client.set(`task:${id}`, JSON.stringify(stored));
    await addMessage(id, "relay-bot", "AI FOLLOW-UP: TEST DATA: which door?", claimTag(stored), stored.proofSubmissionId);
    await addMessage(id, CLAIMANT, "the blue one", claimTag(stored));
    const res = await followup(id, CLAIMANT);
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain("TESTDATA");
    expect(text).not.toContain("TESTCODE");
  });
});

it("a matching question about an older proof cannot authorize re-evaluation", async () => {
  const id = await openPointsTask();
  await claim(id.id, { claimant: CLAIMANT }, CLAIMANT);
  const stored = (await getTask(id.id))!;
  Object.assign(stored, {
    proofImageUrl: "data:image/jpeg;base64,AAAA",
    proofSubmissionId: "replacement",
    aiFollowUp: { question: "Which door?", status: "pending", initialConfidence: 0.7 },
  });
  await mem.current!.client.set(`task:${id.id}`, JSON.stringify(stored));
  await addMessage(id.id, "relay-bot", "Which door?", claimTag(stored), "original-proof");
  await addMessage(id.id, CLAIMANT, "Blue", claimTag(stored));
  expect((await followup(id.id, CLAIMANT)).status).toBe(409);
});
