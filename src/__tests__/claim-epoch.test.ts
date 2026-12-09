import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { createMemoryRedis } from "./helpers/memory-redis";

// FAVOUR14, one claim epoch (8 Dec 2026). The FAVOUR13 cold review (5
// blockers at 8f3a088) found items from an earlier claim acting on a later
// one: a declined proof, a payment prepared for a former helper, a bound
// escrow that took a helper it cannot pay, and chat that crossed claims. Each
// test names its finding. Real store, real messages lib, real routes; the
// chain is mocked at the module boundary. TEST DATA throughout.

const mem = vi.hoisted(() => ({ current: null as any, onFirstRead: null as null | (() => Promise<void>) }));
const chain = vi.hoisted(() => ({
  v2Recipient: null as string | null,
  v2ReadFails: false,
  v2Status: 1,
  favour: null as any,
  fundTx: null as string | null,
  releaseTx: null as string | null,
  payout: null as object | null,
}));

vi.mock("@/lib/redis", () => ({ getRedis: () => mem.current!.client }));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {}, trackVisitor: async () => {} }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ ok: true }), getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/verification-tier", () => ({ tierGateError: async () => null, getUserVerificationLevel: async () => "orb" }));
vi.mock("@/lib/seed-caps", () => ({ checkSeedCap: async () => ({ allowed: true }), recordSeededEarn: async () => {} }));
vi.mock("@/lib/xmtp", () => ({ postClaimNotification: async () => {}, postClaimBriefing: async () => {}, postUserMessage: async () => {}, syncAndProcessMessages: async () => {} }));
vi.mock("@/lib/xmtp-commands", () => ({ processIncomingMessage: async () => null }));
vi.mock("@/lib/ai-chat", () => ({ generateClaimBriefing: async () => null }));
vi.mock("@/lib/notifications", () => ({ notifyTaskClaimed: async () => {}, notifyPaymentReleased: async () => {} }));
vi.mock("@/lib/notifications-store", () => ({ addNotification: async () => {} }));
vi.mock("@/lib/sse", () => ({ broadcastEvent: () => {} }));
vi.mock("@/lib/proof-of-favour", () => ({ recordFavourClaimed: async () => {}, recordFundingReward: async () => {}, recordFavourCompleted: async () => {}, completionPointsFor: () => 10 }));
vi.mock("@/lib/campaign-unlock", () => ({ retryPendingUnlocks: async () => ({ retried: 0, settled: 0 }) }));
vi.mock("@/lib/reputation", () => ({ recordCompletion: async () => {}, getReputation: async () => ({ currentStreak: 0 }) }));
vi.mock("@/lib/contribution-responses", () => ({ campaignIntakePaused: async () => false }));
vi.mock("@/lib/escrow-v2", async (orig) => {
  const actual = await orig<typeof import("@/lib/escrow-v2")>();
  return {
    ...actual,
    findEscrowV2EventTx: async (_id: string, topic: string) => topic === actual.ESCROW_V2_EVENT_FUNDED ? chain.fundTx : chain.releaseTx,
    verifyEscrowV2Receipt: async (hash: string) => hash === chain.fundTx,
    getEscrowV2Record: vi.fn(async () => chain.v2ReadFails ? null
      : { status: chain.v2Status, recipient: chain.v2Recipient ?? "0x" + "00".repeat(20), funder: POSTER, amount: BigInt(5_000_000), deadline: BigInt(9_999_999_999) }),
  };
});
vi.mock("@/lib/favour-pots", async (orig) => {
  const actual = await orig<typeof import("@/lib/favour-pots")>();
  return {
    ...actual, getFavourRecord: vi.fn(async () => chain.favour),
    findPotsEventTx: async (topic: string) => topic === actual.EVENT_FAVOUR_FUNDED ? chain.fundTx : chain.releaseTx,
    verifyPotsReceipt: async (hash: string) => hash === chain.fundTx,
    readFavourPayout: async () => chain.payout,
  };
});

import { createTask, claimTask, submitProof, completeTask, setFollowUp, resolveFollowUp, posterConfirm, getTask, lockPaymentClaim, markEscrowV2Settled, releaseUncheckedProof, markEscrowV2Funded } from "@/lib/store";
import { GET as getProofImage } from "@/app/api/tasks/[id]/proof-image/route";
import { GET as readThread } from "@/app/api/tasks/[id]/messages/route";
import { POST as postCommand } from "@/app/api/tasks/[id]/command/route";
import { POST as claimRoute } from "@/app/api/tasks/[id]/claim/route";
import { handleV4 } from "@/app/api/escrow-v2/v4";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";
import { FAVOUR_POTS_VERSION, FavourStatus } from "@/lib/favour-pots";
import { toApiTask } from "@/lib/task-serializer";

const POSTER = "0x" + "aa".repeat(20);
const ANA = "0x" + "a1".repeat(20);
const BEN = "0x" + "b2".repeat(20);
const ESCROW = "0x" + "cd".repeat(20);
const FUND_TX = "0x" + "ab".repeat(32);
const key = (id: string) => `task:${id}`;
const row = async (id: string) => JSON.parse(JSON.stringify(await mem.current!.client.get(key(id))));
const put = (id: string, r: unknown) => mem.current!.client.set(key(id), JSON.stringify(r));
const cookie = (who: string) => `${SESSION_COOKIE}=${issueSessionToken(who, Date.now())}`;
const tick = () => new Promise((r) => setTimeout(r, 5));
const flag = { verdict: "flag" as const, reasoning: "TEST DATA unsure", confidence: 0.7 };

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret";
  process.env.SESSION_ENFORCE = "true";
  mem.current = createMemoryRedis();
  mem.onFirstRead = null;
  chain.fundTx = null; chain.releaseTx = null; chain.payout = null;
  chain.v2Recipient = null; chain.v2ReadFails = false; chain.v2Status = 1; chain.favour = null;
  // Run a hook right after the next read of a task row, by either read path.
  const c = mem.current.client;
  const get = c.get, ev = c.eval;
  const fire = async () => { const h = mem.onFirstRead; if (h) { mem.onFirstRead = null; await h(); } };
  c.get = async (k: string) => { const v = await get(k); if (k.startsWith("task:")) await fire(); return v; };
  c.eval = async (s: string, k: string[], a: unknown[]) => { const v = await ev(s, k, a); if (s.includes("redis.sha1hex(v)") && String(k[0]).startsWith("task:")) await fire(); return v; };
});

async function newTask(extra: Record<string, unknown> = {}) {
  const t = await createTask({ poster: POSTER, description: "TEST DATA favour", location: "x", bountyUsdc: 5, deadlineHours: 24, rewardType: extra.rewardType ?? "points" } as any);
  if (Object.keys(extra).length) await put(t.id, { ...(await row(t.id)), ...extra });
  return t.id;
}
const boundFunded = { rewardType: "usdc-v2", escrowTxHash: FUND_TX, escrowV2Address: ESCROW, escrowV2Version: 3 };
const potsFunded = { rewardType: "usdc-v2", escrowTxHash: FUND_TX, escrowV2Address: ESCROW, escrowV2Version: FAVOUR_POTS_VERSION };

// A flagged proof by Ana with a follow-up pending, and the proof the follow-up is about.
async function flaggedWithFollowUp(extra: Record<string, unknown>) {
  const id = await newTask(extra);
  await claimTask(id, ANA, undefined, { boundPayee: ANA } as any);
  const saved = (await submitProof(id, "url", "TEST DATA proof", null, ANA, undefined, { boundPayee: ANA }))!;
  const decided = { claimant: ANA, proofSubmissionId: saved.proofSubmissionId!, claimId: (saved as any).claimId ?? null };
  await completeTask(id, flag, decided);
  await setFollowUp(id, "TEST DATA question", 0.7, decided as any);
  return { id, decided };
}

describe("finding 1: a declined proof can never become payable", () => {
  it("a follow-up answered after a bound decline is refused", async () => {
    const { id, decided } = await flaggedWithFollowUp(boundFunded);
    expect(await posterConfirm(id, false, decided)).not.toBeNull();
    expect((await getTask(id))!.claimant).toBe(ANA);
    const late = await resolveFollowUp(id, { verdict: "pass", reasoning: "TEST DATA", confidence: 0.9 }, decided);
    expect(late).toBeNull();
    const after = (await getTask(id))!;
    expect(after.status).toBe("claimed");
    expect(after.verificationResult).toBeNull();
  });

  it("concurrency: a decline that lands while the follow-up is in flight wins", async () => {
    const { id, decided } = await flaggedWithFollowUp(boundFunded);
    mem.onFirstRead = async () => { await posterConfirm(id, false, decided); };
    const late = await resolveFollowUp(id, { verdict: "pass", reasoning: "TEST DATA", confidence: 0.9 }, decided);
    expect(late).toBeNull();
    expect((await getTask(id))!.status).toBe("claimed");
  });
});

describe("finding 2: a FavourPots payment pays only the helper who holds the favour", () => {
  const prepare = (id: string, task: any, recipient: string | undefined = ANA) => handleV4(
    new NextRequest("http://localhost/api/escrow-v2", { method: "POST", headers: { cookie: cookie(POSTER) } }),
    "prepare-release", task, { poster: POSTER, recipient, proofSubmissionId: task.proofSubmissionId ?? null });
  const potsRecord = () => ({ status: FavourStatus.Funded, amount: BigInt(5_000_000), feeBps: 250, deadline: BigInt(9_999_999_999), funder: POSTER, releaser: POSTER, token: "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1" });

  it("refuses to prepare payment for a flagged proof and leaves the claim unlocked", async () => {
    const { id } = await flaggedWithFollowUp(potsFunded);
    chain.favour = potsRecord();
    const response = await prepare(id, await getTask(id));
    expect(response.status).toBe(409);
    expect((await row(id)).paymentClaim).toBeFalsy();
  });

  it("after a payment is prepared for accepted proof, a stale decline cannot move the claim", async () => {
    const { id, decided } = await flaggedWithFollowUp(potsFunded);
    chain.favour = potsRecord();
    await completeTask(id, { verdict: "pass", reasoning: "Accepted", confidence: 0.9 }, decided);
    const res = await prepare(id, await getTask(id));
    expect(res.status).toBe(200);
    expect((await res.json()).recipient.toLowerCase()).toBe(ANA);
    await resolveFollowUp(id, { verdict: "fail", reasoning: "TEST DATA", confidence: 0.9 }, decided);
    expect(await claimTask(id, BEN)).toBeNull();
    expect((await getTask(id))!.claimant).toBe(ANA);
  });

  it("concurrency: Ben takes over between the read and the prepare, so no payload for Ana", async () => {
    const { id, decided } = await flaggedWithFollowUp(potsFunded);
    chain.favour = potsRecord();
    const stale = await getTask(id);
    await resolveFollowUp(id, { verdict: "fail", reasoning: "TEST DATA", confidence: 0.9 }, decided);
    await claimTask(id, BEN);
    const res = await prepare(id, stale);
    const body = await res.json();
    expect(res.status).toBe(409);
    expect(body.payload).toBeUndefined();
  });
});

describe("round 1: the payment names the helper the poster saw, and the lock ends", () => {
  const prepare = (task: any, recipient?: string) => handleV4(
    new NextRequest("http://localhost/api/escrow-v2", { method: "POST", headers: { cookie: cookie(POSTER) } }),
    "prepare-release", task, { poster: POSTER, recipient, proofSubmissionId: task.proofSubmissionId ?? null });
  const potsRecord = () => ({ status: FavourStatus.Funded, amount: BigInt(5_000_000), feeBps: 250, deadline: BigInt(9_999_999_999), funder: POSTER, releaser: POSTER, token: "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1" });

  it("finding 1: a screen that showed Ana gets no payload once Ben holds the favour", async () => {
    const { id, decided } = await flaggedWithFollowUp(potsFunded);
    chain.favour = potsRecord();
    await resolveFollowUp(id, { verdict: "fail", reasoning: "TEST DATA", confidence: 0.9 }, decided);
    await claimTask(id, BEN);
    const res = await prepare(await getTask(id), ANA);
    expect(res.status).toBe(409);
    expect((await res.json()).payload).toBeUndefined();
    expect((await prepare(await getTask(id))).status).toBe(409);
  });

  it("a prepared payment for accepted proof keeps its helper however late it is signed", async () => {
    const { id, decided } = await flaggedWithFollowUp(potsFunded);
    chain.favour = potsRecord();
    await completeTask(id, { verdict: "pass", reasoning: "Accepted", confidence: 0.9 }, decided);
    expect((await prepare(await getTask(id), ANA)).status).toBe(200);
    const r = await row(id);
    r.paymentClaim.at = Date.now() - 24 * 3600_000;
    await put(id, r);
    await resolveFollowUp(id, { verdict: "fail", reasoning: "TEST DATA", confidence: 0.9 }, decided);
    expect((await getTask(id))!.claimant).toBe(ANA);
    expect(await claimTask(id, BEN)).toBeNull();
  });

  it("the pay screen's own view of the helper is accepted", async () => {
    const { id, decided } = await flaggedWithFollowUp(potsFunded);
    chain.favour = potsRecord();
    await completeTask(id, { verdict: "pass", reasoning: "Accepted", confidence: 0.9 }, decided);
    const seen = toApiTask((await getTask(id))!, POSTER);
    const res = await prepare(await getTask(id), seen.claimant as string);
    expect(res.status).toBe(200);
    expect((await res.json()).recipient.toLowerCase()).toBe(ANA);
  });

  it("a stale proof token from the same wallet cannot prepare a payment", async () => {
    const { id, decided } = await flaggedWithFollowUp(potsFunded);
    chain.favour = potsRecord();
    await completeTask(id, { verdict: "pass", reasoning: "Accepted", confidence: 0.9 }, decided);
    const task = (await getTask(id))!;
    const response = await handleV4(
      new NextRequest("http://localhost/api/escrow-v2", { method: "POST", headers: { cookie: cookie(POSTER) } }),
      "prepare-release", task, { poster: POSTER, recipient: ANA, proofSubmissionId: "earlier-proof" });
    expect(response.status).toBe(409);
    expect((await row(id)).paymentClaim).toBeFalsy();
  });

  it("finding 8: a proof that names an ended claim is refused, even from the same person", async () => {
    const id = await newTask();
    const first = (await claimTask(id, ANA))!;
    await completeTask(id, { verdict: "fail", reasoning: "TEST DATA", confidence: 0.9 }, { claimant: ANA, claimId: (first as any).claimId ?? null, proofSubmissionId: null } as any);
    await mem.current!.client.srem(`failed_claimants:${id}`, ANA);
    const r = await row(id); r.status = "open"; r.claimant = null; delete r.claimId; await put(id, r);
    await claimTask(id, ANA);
    expect(await submitProof(id, "url", "TEST DATA late command", null, ANA, undefined, { claimId: (first as any).claimId ?? "c-old" } as any)).toBeNull();
  });

  it("finding 11: a late pass refused under it gives the completer slot back", async () => {
    const id = await newTask({ maxCompletions: 3 });
    await claimTask(id, ANA);
    const saved = (await submitProof(id, "url", "TEST DATA proof", null, ANA, undefined, { boundPayee: ANA }))!;
    const decided = { claimant: ANA, proofSubmissionId: saved.proofSubmissionId!, claimId: (saved as any).claimId ?? null };
    await completeTask(id, flag, decided);
    // A new proof lands while the approval is being applied.
    mem.onFirstRead = async () => { await submitProof(id, "url2", "TEST DATA newer proof", null, ANA); };
    expect(await posterConfirm(id, true, decided)).toBeNull();
    expect(await mem.current!.client.sismember(`completed_claimants:${id}`, ANA.toLowerCase())).toBe(0);
  });
});

describe("finding 3: a reopened bound escrow refuses a helper it cannot pay", () => {
  const claim = (id: string, who: string) => claimRoute(
    new NextRequest(`http://localhost/api/tasks/${id}/claim`, { method: "POST", headers: { "content-type": "application/json", cookie: cookie(who) }, body: JSON.stringify({ claimant: who }) }),
    { params: Promise.resolve({ id }) });

  it("Ben is refused with a clear message; Ana, the wallet the contract pays, may claim", async () => {
    const id = await newTask(boundFunded);
    chain.v2Recipient = ANA;
    const res = await claim(id, BEN);
    expect(res.status).toBe(409);
    expect((await res.json()).message).toMatch(/locked to the helper who first took it/);
    expect((await getTask(id))!.claimant).toBeNull();
    expect((await claim(id, ANA)).status).toBe(200);
  });

  it("refuses a first claim on a refunded bound deposit", async () => {
    const id = await newTask(boundFunded);
    chain.v2Recipient = ANA;
    chain.v2Status = 3;
    expect((await claim(id, ANA)).status).toBe(409);
    expect((await getTask(id))!.claimant).toBeNull();
  });

  it("a failed chain read refuses the claim", async () => {
    const id = await newTask(boundFunded);
    chain.v2ReadFails = true;
    expect((await claim(id, ANA)).status).toBe(503);
  });

  it("the store refuses a claim on a reopened bound escrow when nobody proved the payee", async () => {
    const id = await newTask(boundFunded);
    expect(await claimTask(id, BEN)).toBeNull();
  });
});

describe("round 1 finding 9: a helper holding a legacy claim reads only attributable chat", () => {
  const thread = async (id: string, who: string) => {
    const res = await readThread(new NextRequest(`http://localhost/api/tasks/${id}/messages`, { headers: { cookie: cookie(who) } }), { params: Promise.resolve({ id }) });
    return ((await res.json()).messages as Array<{ text: string }>).map((m) => m.text);
  };
  it("a legacy claimant sees new replies but no untagged history", async () => {
    const id = await newTask();
    const r = await row(id);
    delete r.claimId; delete r.claimedAt; delete r.firstClaimedAt;
    await put(id, { ...r, status: "claimed", claimant: ANA });
    await mem.current!.client.rpush(`msgs:${id}`, JSON.stringify({ id: "m1", taskId: id, sender: "relay-bot", text: "TEST DATA follow-up question", timestamp: new Date().toISOString() }));
    const res = await postCommand(new NextRequest(`http://localhost/api/tasks/${id}/command`, { method: "POST", headers: { "content-type": "application/json", cookie: cookie(ANA) }, body: JSON.stringify({ sender: ANA, message: "TEST DATA ana reply" }) }), { params: Promise.resolve({ id }) });
    expect(res.status).toBe(200);
    const seen = await thread(id, ANA);
    expect(seen).not.toContain("TEST DATA follow-up question");
    expect(seen).toContain("TEST DATA ana reply");
  });
});

describe("finding 4: legacy chats stay with the claim they were written in", () => {
  const thread = async (id: string, who: string) => {
    const res = await readThread(new NextRequest(`http://localhost/api/tasks/${id}/messages`, { headers: { cookie: cookie(who) } }), { params: Promise.resolve({ id }) });
    return ((await res.json()).messages as Array<{ text: string }>).map((m) => m.text);
  };
  const legacyMessage = (id: string, sender: string, text: string, at: Date) =>
    mem.current!.client.rpush(`msgs:${id}`, JSON.stringify({ id: crypto.randomUUID(), taskId: id, sender, text, timestamp: at.toISOString() }));

  // A row as production stores it today: no claim id, no firstClaimedAt.
  async function legacyReopened() {
    const id = await newTask();
    const r = await row(id);
    const claimedAt = new Date(Date.now() - 60_000);
    await legacyMessage(id, ANA, "TEST DATA Ana private chat", new Date(claimedAt.getTime() + 1000));
    await legacyMessage(id, "relay-bot", "TEST DATA Ana proof note echo", new Date(claimedAt.getTime() + 2000));
    delete r.firstClaimedAt; delete r.claimId;
    await put(id, { ...r, status: "open", claimant: null, claimedAt: claimedAt.toISOString() });
    return id;
  }

  it("the first claim after release does not show Ben the earlier helper's chat", async () => {
    const id = await legacyReopened();
    await claimTask(id, BEN);
    const seen = await thread(id, BEN);
    expect(seen).not.toContain("TEST DATA Ana private chat");
    expect(seen).not.toContain("TEST DATA Ana proof note echo");
    expect(await thread(id, POSTER)).toContain("TEST DATA Ana private chat");
  });

  it("concurrency: an untagged message written after Ben's claim is not shown to Ben", async () => {
    const id = await legacyReopened();
    await claimTask(id, BEN);
    await tick();
    await legacyMessage(id, "relay-bot", "TEST DATA late legacy write", new Date());
    expect(await thread(id, BEN)).not.toContain("TEST DATA late legacy write");
  });
});

it("reserves the exact proof for bound and FavourPots escrow and refuses a different proof", async () => {
  for (const funding of [boundFunded, potsFunded]) {
    const id = await newTask(funding);
    await claimTask(id, ANA, undefined, { boundPayee: ANA });
    const saved = (await submitProof(id, null, "TEST DATA accepted proof", null, ANA, undefined, { boundPayee: ANA }))!;
    const expected = { claimant: ANA, claimId: saved.claimId ?? null, proofSubmissionId: saved.proofSubmissionId! };
    await completeTask(id, { verdict: "pass", reasoning: "TEST DATA", confidence: 0.9 }, expected);
    const approved = await lockPaymentClaim(id, expected);
    expect(approved?.paymentClaim).toMatchObject({
      claimId: expected.claimId, proofSubmissionId: expected.proofSubmissionId, recipient: ANA,
    });
    const changed = { ...(await row(id)), proofSubmissionId: "replacement-proof" };
    await put(id, changed);
    expect(await lockPaymentClaim(id, { ...expected, proofSubmissionId: "replacement-proof" })).toBeNull();
    expect(await markEscrowV2Settled((await getTask(id))!, FUND_TX, 5)).toBeNull();
    expect((await row(id)).settlementTx).toBeFalsy();
    await put(id, approved);
    expect(await markEscrowV2Settled(approved!, FUND_TX, 5)).toMatchObject({ settlementTx: FUND_TX });
  }
});

it("leaves a replacement proof in place when an older verification fails to run", async () => {
  const id = await newTask();
  const first = (await submitProof(id, null, "first proof", null, ANA))!;
  const second = (await submitProof(id, null, "replacement proof", null, ANA))!;
  await releaseUncheckedProof(id, true, { claimant: ANA, claimId: first.claimId!, proofSubmissionId: first.proofSubmissionId! });
  expect(await getTask(id)).toMatchObject({ status: "claimed", proofSubmissionId: second.proofSubmissionId, proofNote: "replacement proof" });
});

it("a funded FavourPots helper retains their claim after failure and may revise", async () => {
  const { id, decided } = await flaggedWithFollowUp(potsFunded);
  await resolveFollowUp(id, { verdict: "fail", reasoning: "Test proof needs revision", confidence: 0.9 }, decided);
  expect(await claimTask(id, BEN)).toBeNull();
  expect(await submitProof(id, null, "Another person's work", null, BEN)).toBeNull();
  expect(await submitProof(id, null, "Revised work", null, ANA)).toMatchObject({ claimant: ANA, claimId: decided.claimId });
});

it("does not turn a delayed submission for an ended claim into a new claim", async () => {
  const id = await newTask();
  const first = (await submitProof(id, null, "First proof", null, ANA))!;
  const claimId = first.claimId!;
  await completeTask(id, { verdict: "fail", reasoning: "Test failure", confidence: 0.9 }, { claimant: ANA, claimId, proofSubmissionId: first.proofSubmissionId! });
  expect((await getTask(id))?.status).toBe("open");
  expect(await submitProof(id, null, "A delayed note", null, ANA, undefined, { claimId })).toBeNull();
});

it("returns no hidden favour to a new helper", async () => {
  const id = await newTask({ hiddenAt: "2026-12-01" });
  const result = await claimRoute(new NextRequest(`http://localhost/api/tasks/${id}/claim`, {
    method: "POST", headers: { cookie: cookie(ANA) }, body: JSON.stringify({ claimant: ANA }),
  }), { params: Promise.resolve({ id }) });
  expect(result.status).toBe(404);
  expect((await row(id)).claimant).toBeNull();
});

it("keeps a paid review's proof out of the guest task view", async () => {
  const id = await newTask({ ...boundFunded, companyCampaignId: "project-fixture", claimant: ANA, proofNote: "private proof", proofImageUrl: "https://example.test/fixture", verificationResult: flag });
  const task = (await getTask(id))!;
  expect(toApiTask(task)).toMatchObject({ bountyUsdc: 5, proofNote: null, proofImageUrl: null, verificationResult: null });
  expect(toApiTask(task, POSTER)).toMatchObject({ proofNote: "private proof" });
});

it("refuses a first claim when the FavourPots deposit has already refunded", async () => {
  const id = await newTask(potsFunded);
  chain.favour = { status: FavourStatus.Refunded };
  const result = await claimRoute(new NextRequest(`http://localhost/api/tasks/${id}/claim`, {
    method: "POST", headers: { cookie: cookie(ANA) }, body: JSON.stringify({ claimant: ANA }),
  }), { params: Promise.resolve({ id }) });
  expect(result.status).toBe(409);
  expect((await row(id)).claimant).toBeNull();
});


it("streams a paid review image to its parties only", async () => {
  const id = await newTask({ ...boundFunded, companyCampaignId: "project-fixture", claimant: ANA, proofImageUrl: "data:image/jpeg;base64,AAAA" });
  const url = `http://localhost/api/tasks/${id}/proof-image?i=0`;
  const context = { params: Promise.resolve({ id }) };
  expect((await getProofImage(new NextRequest(url), context)).status).toBe(404);
  const own = await getProofImage(new NextRequest(url, { headers: { cookie: cookie(POSTER) } }), context);
  expect(own.status).toBe(200);
  expect(own.headers.get("Cache-Control")).toBe("private, no-store");
});

it("keeps a funded decline when a replacement was already waiting to be saved", async () => {
  const { id, decided } = await flaggedWithFollowUp(potsFunded);
  const observed = (await getTask(id))!;
  const expectation = { status: observed.status, claimId: observed.claimId ?? null, previousProof: decided };
  mem.onFirstRead = async () => { await posterConfirm(id, false, decided); };
  expect(await submitProof(id, null, "Waiting replacement", null, ANA, undefined, expectation)).toBeNull();
  expect(await getTask(id)).toMatchObject({ status: "claimed", claimant: ANA, proofNote: null });
});

it("keeps private images out of historical jury cards", async () => {
  const privateId = await newTask({ ...potsFunded, companyCampaignId: "test-review", proofImageUrl: "https://example.test/fixture" });
  const publicId = await newTask({ proofImageUrl: "data:image/jpeg;base64,AAAA" });
  for (const [card, id] of [["private", privateId], ["public", publicId]]) {
    await import("@/lib/jury").then(({ persistCardAnswer }) => persistCardAnswer(card, {
      judge: null, proofTaskId: id, descTaskId: id, isMatch: true,
    }));
  }
  const { GET } = await import("@/app/api/jury/card/[cardId]/image/route");
  const read = (cardId: string) => GET(new NextRequest(`http://localhost/api/jury/card/${cardId}/image`), {
    params: Promise.resolve({ cardId }),
  });
  const response = await read("private");
  expect(response.status).toBe(404);
  expect(response.headers.get("location")).toBeNull();
  expect((await read("public")).status).toBe(200);
});

it("holds an open historical funded FavourPots row without first-claim evidence", async () => {
  const id = await newTask({ ...potsFunded, firstClaimAvailable: undefined });
  expect(await claimTask(id, ANA)).toBeNull();
  expect(await submitProof(id, null, "Attempted replacement", null, ANA)).toBeNull();
});

it("books a historic bound deposit without clearing its current helper", async () => {
  const id = await newTask({ rewardType: "usdc-v2", claimant: ANA, status: "claimed" });
  const funding = { contractAddress: ESCROW, version: 3, fundTxHash: FUND_TX, boundRecipient: BEN };
  const result = await markEscrowV2Funded(id, funding);
  expect(result).toMatchObject({ claimant: ANA, status: "claimed", escrowTxHash: FUND_TX });
  expect(await submitProof(id, null, "Revision", null, ANA, undefined, { boundPayee: BEN })).toBeNull();
  expect(await claimTask(id, BEN, undefined, { boundPayee: BEN })).toBeNull();
});

it("allows a confirmed first FavourPots claim and keeps the helper", async () => {
  const id = await newTask(potsFunded);
  chain.favour = {
    status: FavourStatus.Funded, funder: POSTER, amount: BigInt(5_000_000),
    token: (await import("@/lib/contracts")).USDC_ADDRESS,
  };
  const request = new NextRequest(`http://localhost/api/tasks/${id}/claim`, {
    method: "POST", headers: { cookie: cookie(ANA) }, body: JSON.stringify({ claimant: ANA }),
  });
  const result = await claimRoute(request, { params: Promise.resolve({ id }) });
  expect(result.status).toBe(200);
  expect(await getTask(id)).toMatchObject({ claimant: ANA, firstClaimAvailable: false });
});

it("refuses a chat claim when the FavourPots deposit is closed", async () => {
  const id = await newTask(potsFunded);
  chain.favour = { status: FavourStatus.Refunded };
  const { processIncomingMessage } = await vi.importActual<typeof import("@/lib/xmtp-commands")>("@/lib/xmtp-commands");
  expect(await processIncomingMessage(id, ANA, "claim")).toMatch(/Payment could not be verified/);
  expect((await getTask(id))!.claimant).toBeNull();
});

it("asks a pending claimant to recheck when the funding record changes before the write", async () => {
  const id = await newTask({ rewardType: "usdc-v2" });
  const observed = (await getTask(id))!;
  mem.onFirstRead = async () => {
    await markEscrowV2Funded(id, { contractAddress: ESCROW, version: 4, fundTxHash: FUND_TX });
  };
  const expectation = { boundPayee: null, funding: observed };
  expect(await claimTask(id, ANA, undefined, expectation)).toBeNull();
  expect(await getTask(id)).toMatchObject({ claimant: null, escrowTxHash: FUND_TX });
});

it("holds an open historical USDC row with no surviving funding or first-claim fields", async () => {
  const id = await newTask({ rewardType: "usdc-v2", firstClaimAvailable: undefined });
  expect(await claimTask(id, ANA)).toBeNull();
  expect(await submitProof(id, null, "Attempted replacement", null, ANA)).toBeNull();
});

it.each([3, 4])("books a confirmed approved release with a missing rail-%i binding field", async (version) => {
  const funded = version === 3 ? boundFunded : potsFunded;
  const claimId = "historical-claim";
  const proofSubmissionId = "historical-proof";
  const id = await newTask({
    ...funded,
    ...(version === 3 ? { escrowV2Address: null } : { escrowV2Version: null }),
    status: "completed", claimant: ANA, claimId, proofSubmissionId,
    verificationResult: { ...flag, verdict: "pass" },
    paymentClaim: { claimId, proofSubmissionId, recipient: ANA, at: 1 },
  });
  const { USDC_ADDRESS } = await import("@/lib/contracts");
  chain.v2Status = 2;
  chain.v2Recipient = ANA;
  chain.favour = { status: FavourStatus.Released, funder: POSTER, token: USDC_ADDRESS, amount: BigInt(5_000_000), feeBps: 250 };
  chain.fundTx = FUND_TX;
  chain.releaseTx = "0x" + "ef".repeat(32);
  chain.payout = { recipient: ANA, net: BigInt(4_875_000), fee: BigInt(125_000) };
  // An issued target recovers the missing field while the paid receipt still
  // has to match the chain and the approval. No wallet or transfer is called.
  await mem.current!.client.set(`escrow-funding-intent:${id}`, { address: ESCROW, version });

  const { GET } = await import("@/app/api/cron/reconcile-settlements/route");
  vi.stubEnv("CRON_SECRET", "fixture-cron");
  try {
    const response = await GET(new NextRequest("http://localhost/api/cron/reconcile-settlements", {
      headers: { authorization: "Bearer fixture-cron" },
    }));
    expect((await response.json()).settledTaskIds).toContain(id);
    expect(await getTask(id)).toMatchObject({
      escrowV2Version: version, escrowV2Address: ESCROW, escrowTxHash: FUND_TX, settlementTx: chain.releaseTx,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
