/**
 * ADVERSARIAL GUARD: the escrow-v2 APP flow, attacked by failure class
 * (SECURITY-INVARIANTS.md method — audit the class, not the vibe).
 *
 * Classes covered:
 *   1. DARK RAIL — flag off => every v2 surface 404s / refuses.
 *   2. FAKE FUNDING AT POST — client-sent escrow markers on a v2 post are dropped.
 *   3. CAPS — env caps enforced server-side when set (unlimited by default).
 *   4. DEMAND GATE — no fund step before a claimant exists (money moves only
 *      with a matched counterparty).
 *   5. DOUBLE-FUND — second fund attempt refused at both app and chain level.
 *   6. ACCEPT-SWAP AFTER FUND — recipient mismatch on-chain => fail closed.
 *   7. MARK-PAID WITHOUT CHAIN STATE — verify-* refuse whenever the chain
 *      does not show the claimed state; nothing books off a client's word.
 *   8. WALLET-BOUND CLAIMS — dev/non-wallet claimants can never become
 *      recipients of a v2 escrow.
 *
 * The chain itself is mocked at the module boundary (getEscrowV2Record etc.);
 * everything else — route logic, config parsing, builders — is real.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

// ---------------------------------------------------------------------------
// Controllable chain state
// ---------------------------------------------------------------------------
const chain = {
  record: null as null | {
    funder: string;
    recipient: string;
    amount: bigint;
    deadline: bigint;
    status: number;
  },
  eventTx: null as string | null,
};

const fundingIntents = new Map<string, { address: string; version: number }>();
vi.mock("@/lib/escrow-funding-intent", () => ({
  getEscrowFundingIntent: async (id: string) => fundingIntents.get(id) ?? null,
  reserveEscrowFundingTargets: async (owner: string, [id]: string[], target: { address: string; version: number }, max: number) => {
    const outstanding = [...tasks.values()].filter((task) => task.rewardType === "usdc-v2" &&
      task.poster === owner && task.escrowTxHash && !task.settlementTx && !task.escrowV2RefundTx).length;
    if (outstanding >= max) return "cap";
    const old = fundingIntents.get(id);
    if (old) return old.address === target.address && old.version === target.version ? "ok" : "conflict";
    fundingIntents.set(id, target);
    return "ok";
  },
}));

vi.mock("@/lib/favour-pots", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/favour-pots")>(),
  getFavourRecord: vi.fn(async () => ({ status: 0 })),
}));

vi.mock("@/lib/escrow-v2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/escrow-v2")>();
  return {
    ...actual,
    getEscrowV2Record: vi.fn(async () => chain.record ?? { status: 0 }),
    verifyEscrowV2Funded: vi.fn(
      async (_taskId: string, expected: { recipient?: string; amount: bigint; funder: string }) => {
        const rec = chain.record;
        if (!rec) return null;
        const ok =
          rec.status === 1 &&
          (!expected.recipient || rec.recipient.toLowerCase() === expected.recipient.toLowerCase()) &&
          rec.funder.toLowerCase() === expected.funder.toLowerCase() &&
          rec.amount === expected.amount;
        return ok ? rec : null;
      }
    ),
    verifyEscrowV2Receipt: vi.fn(async () => false),
    findEscrowV2EventTx: vi.fn(async () => chain.eventTx),
    refundExpiredEscrowV2: vi.fn(async () => null),
  };
});

// ---------------------------------------------------------------------------
// In-memory store with the REAL transition semantics
// ---------------------------------------------------------------------------
type StoredTask = Record<string, unknown> & { id: string };
const tasks = new Map<string, StoredTask>();

vi.mock("@/lib/store", () => ({
  getTask: async (id: string) => tasks.get(id),
  listTasks: async () => Array.from(tasks.values()),
  createTask: async (input: Record<string, unknown>) => {
    const task = {
      id: `t${tasks.size + 1}`,
      claimant: null,
      status: "open",
      escrowV2Address: null,
      escrowV2Version: null,
      escrowV2RefundTx: null,
      settlementTx: null,
      pendingRelease: false,
      completionCount: 0,
      deadline: new Date(Date.now() + (Number(input.deadlineHours) || 24) * 3600_000).toISOString(),
      createdAt: new Date().toISOString(),
      agent: null,
      verificationResult: null,
      claimantVerification: null,
      ...input,
    };
    tasks.set(task.id, task);
    return task;
  },
  markEscrowV2Funded: async (id: string, info: { contractAddress: string; version: number; fundTxHash: string; boundRecipient?: string }) => {
    const t = tasks.get(id);
    if (!t || t.rewardType !== "usdc-v2") return null;
    if (t.escrowTxHash && t.escrowV2Address) return t;
    if (t.claimant && info.boundRecipient && t.claimant !== info.boundRecipient) Object.assign(t, { claimant: null, status: "open" });
    t.escrowTxHash = info.fundTxHash;
    t.escrowV2Address = info.contractAddress;
    t.escrowV2Version = info.version;
    return t;
  },
  lockPaymentClaim: async (id: string, expected: { proofSubmissionId: string | null }) => {
    const row = tasks.get(id);
    if (!row || !expected.proofSubmissionId || expected.proofSubmissionId !== row.proofSubmissionId) return null;
    row.paymentClaim = { claimId: row.claimId ?? null, recipient: row.claimant, proofSubmissionId: expected.proofSubmissionId };
    return row;
  },
  recordUnmatchedEscrowPayout: async () => {},
  markEscrowV2Settled: async (task: { id: string }, tx: string) => {
    const t = tasks.get(task.id);
    if (!t || t.rewardType !== "usdc-v2" || !t.escrowV2Address) return null;
    t.status = "completed";
    t.pendingRelease = false;
    t.settlementTx = tx;
    return t;
  },
  markEscrowV2Refunded: async (expected: StoredTask, tx: string) => {
    const t = tasks.get(expected.id);
    if (!t || t.rewardType !== "usdc-v2" || !expected.escrowV2Address) return null;
    t.escrowV2Address = expected.escrowV2Address;
    t.escrowV2Version = expected.escrowV2Version;
    t.escrowV2RefundTx = tx;
    if (t.status !== "completed") t.status = "expired";
    return t;
  },
}));

vi.mock("@/lib/rate-limit", () => ({
  rateLimit: async () => ({ ok: true }),
  getClientIp: () => "127.0.0.1",
}));
// Identity at POST /api/tasks is pinned by tasks-route-poster-auth.test.ts,
// including the usdc-v2 cases. Here it passes so these cases reach the v2 branch.
const viewer = vi.hoisted(() => ({ wallet: null as string | null }));
vi.mock("@/lib/session", () => ({ ownershipError: () => null, ownerRefusal: () => null, getAuthedAddress: () => viewer.wallet }));
const recordCompletion = vi.fn(async () => ({}));
vi.mock("@/lib/reputation", () => ({
  recordCompletion: (...a: unknown[]) => (recordCompletion as (...x: unknown[]) => unknown)(...a),
  getReputation: async () => ({ currentStreak: 0 }),
}));
vi.mock("@/lib/proof-of-favour", () => ({
  recordFavourPosted: async () => {},
  recordFavourCompleted: async () => {},
  recordFundingReward: async () => {},
  completionPointsFor: () => 15, streakBonusFor: (streak: number) => streak,
}));
vi.mock("@/lib/notifications", () => ({ notifyPaymentReleased: async () => {} }));
vi.mock("@/lib/notifications-store", () => ({ addNotification: async () => {} }));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));
// tasks-route periphery
vi.mock("@/lib/escrow", () => ({ isEscrowTaskFunded: async () => false }));
vi.mock("@/lib/ai-chat", () => ({ generateLocationBriefing: async () => null }));
vi.mock("@/lib/messages", () => ({ addMessage: async () => {} }));
vi.mock("@/lib/xmtp", () => ({ postTaskCreated: async () => {} }));
vi.mock("@/lib/sse", () => ({ broadcastEvent: () => {} }));

import { GET as escrowGET, POST as escrowPOST } from "@/app/api/escrow-v2/route";
import { POST as tasksPOST } from "@/app/api/tasks/route";
// escrowV2Address passes through the partial mock to the real config source,
// so this file never hardcodes the contract literal (address-isolation guard).
import { escrowV2Address } from "@/lib/escrow-v2";

const POSTER = "0xAAaAaAaaAaAaAaaAaAAAAAAAAaaaAAAAAAAAaaaa";
const CLAIMANT = "0x244eEE7101fEE95D5040452d235dEa5A5bAA786b";
const ATTACKER = "0xBBbBBBbbbBBBbbbbBbbBBbBBbBbbbBbBbBbbBBbB";
const CONTRACT = escrowV2Address();
const TX = "0x" + "ab".repeat(32);

function escrowReq(body: Record<string, unknown>) {
  return new Request("http://localhost/api/escrow-v2", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as never;
}
function escrowGet(taskId?: string) {
  return new NextRequest(`http://localhost/api/escrow-v2${taskId ? `?taskId=${taskId}` : ""}`);
}
function taskReq(body: Record<string, unknown>) {
  return new Request("http://localhost/api/tasks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as never;
}

function seedV2Task(over: Record<string, unknown> = {}) {
  const task = {
    id: "task-1",
    poster: POSTER,
    claimant: CLAIMANT,
    status: "claimed",
    rewardType: "usdc-v2",
    bountyUsdc: 5,
    description: "walk my dog around the block",
    location: "Paris",
    deadline: new Date(Date.now() + 24 * 3600_000).toISOString(),
    createdAt: new Date().toISOString(),
    onChainId: null,
    escrowTxHash: null,
    escrowV2Address: null,
    escrowV2Version: null,
    escrowV2RefundTx: null,
    settlementTx: null,
    pendingRelease: false,
    completionCount: 0,
    maxCompletions: 1,
    verificationResult: null,
    claimantVerification: "orb",
    agent: null,
    ...over,
  };
  tasks.set(task.id, task);
  return task;
}

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("ESCROW_V2_ENABLED", "1");
  // This file guards the V2_1 rail (version 3). Since 2 Nov 2026 new fundings default to
  // FavourPots (version 4, see escrow-v4-flow.guard.test.ts); FAVOUR_RAIL=v2 keeps these
  // unfunded fixtures on V2_1, which is also how every already-pinned V2_1 task behaves.
  vi.stubEnv("FAVOUR_RAIL", "v2");
  tasks.clear();
  fundingIntents.clear();
  chain.record = null;
  chain.eventTx = null;
  recordCompletion.mockClear();
  viewer.wallet = null;
});

// ---------------------------------------------------------------------------
// 1. DARK RAIL
// ---------------------------------------------------------------------------
describe("class 1 — dark rail", () => {
  it("flag off => GET and every POST action 404", async () => {
    vi.stubEnv("ESCROW_V2_ENABLED", "");
    expect((await escrowGET(escrowGet())).status).toBe(404);
    for (const action of ["prepare-fund", "verify-funded", "prepare-release", "verify-released", "prepare-refund", "verify-refunded", "refund-expired"]) {
      const res = await escrowPOST(escrowReq({ action, taskId: "task-1" }));
      expect(res.status, action).toBe(404);
    }
  });

  it("flag off => a usdc-v2 post is rejected, not converted", async () => {
    vi.stubEnv("ESCROW_V2_ENABLED", "");
    const res = await tasksPOST(taskReq({
      poster: POSTER,
      description: "water my plants while I travel for two weeks please",
      location: "Paris",
      bountyUsdc: 5,
      deadlineHours: 24,
      rewardType: "usdc-v2",
    }));
    expect(res.status).toBe(400);
    expect(tasks.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. FAKE FUNDING AT POST + 3. CAPS
// ---------------------------------------------------------------------------
describe("class 2/3 — posting is moneyless and capped only by config", () => {
  const post = (over: Record<string, unknown> = {}) => taskReq({
    poster: POSTER,
    description: "water my plants while I travel for two weeks please",
    location: "Paris",
    bountyUsdc: 5,
    deadlineHours: 24,
    rewardType: "usdc-v2",
    ...over,
  });

  it("a v2 post NEVER stores client escrow markers", async () => {
    const res = await tasksPOST(post({ onChainId: 7, escrowTxHash: TX }));
    expect(res.status).toBe(201);
    const { task } = await res.json();
    expect(task.rewardType).toBe("usdc-v2");
    expect(task.onChainId).toBeNull();
    expect(task.escrowTxHash).toBeNull();
  });

  it("no cap by default (campaigns are first-class): a $500 favour posts", async () => {
    const res = await tasksPOST(post({ bountyUsdc: 500 }));
    expect(res.status).toBe(201);
  });

  it("ESCROW_V2_MAX_USD, when set, is enforced server-side", async () => {
    vi.stubEnv("ESCROW_V2_MAX_USD", "10");
    const res = await tasksPOST(post({ bountyUsdc: 25 }));
    expect(res.status).toBe(400);
  });

  it("a non-wallet poster cannot open a v2 favour (they could never fund it)", async () => {
    const res = await tasksPOST(post({ poster: "dev_alice" }));
    expect(res.status).toBe(400);
  });

  it("v2 favours are single-completion", async () => {
    const res = await tasksPOST(post({ maxCompletions: 3 }));
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// 4. DEMAND GATE + 5. DOUBLE-FUND + concurrency
// ---------------------------------------------------------------------------
describe("class 4/5 — fund step is demand-gated and single-shot", () => {
  it("no claimant => no fund transaction exists", async () => {
    seedV2Task({ status: "open", claimant: null });
    const res = await escrowPOST(escrowReq({ action: "prepare-fund", taskId: "task-1", poster: POSTER }));
    expect(res.status).toBe(400);
  });

  it("only the poster can request the fund payload", async () => {
    seedV2Task();
    const res = await escrowPOST(escrowReq({ action: "prepare-fund", taskId: "task-1", poster: ATTACKER }));
    expect(res.status).toBe(403);
  });

  it("happy path: claimed task => approve+fund calldata bound to claimant and config contract", async () => {
    seedV2Task();
    const res = await escrowPOST(escrowReq({ action: "prepare-fund", taskId: "task-1", poster: POSTER }));
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.payload.transactions).toHaveLength(2);
    expect(data.payload.transactions[1].to).toBe(CONTRACT);
    expect(data.recipient).toBe(CLAIMANT);
    expect(data.amount).toBe("5000000");
    expect(data.disclosure).toContain("Auto-refundable");
  });

  it("already funded in the app => 409", async () => {
    seedV2Task({ escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    const res = await escrowPOST(escrowReq({ action: "prepare-fund", taskId: "task-1", poster: POSTER }));
    expect(res.status).toBe(409);
  });

  it("escrow slot already used on-chain => 409 even if the app record looks clean", async () => {
    seedV2Task();
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(9999999999), status: 1 };
    const res = await escrowPOST(escrowReq({ action: "prepare-fund", taskId: "task-1", poster: POSTER }));
    expect(res.status).toBe(409);
  });

  it("ESCROW_V2_MAX_CONCURRENT, when set, blocks the Nth open funded escrow", async () => {
    vi.stubEnv("ESCROW_V2_MAX_CONCURRENT", "1");
    seedV2Task({ id: "task-0", escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    seedV2Task();
    const res = await escrowPOST(escrowReq({ action: "prepare-fund", taskId: "task-1", poster: POSTER }));
    expect(res.status).toBe(429);
  });
});

// ---------------------------------------------------------------------------
// 6. ACCEPT-SWAP + 7. MARK-PAID WITHOUT CHAIN STATE
// ---------------------------------------------------------------------------
describe("class 6/7 — app state only ever follows verified chain state", () => {
  it("verify-funded refuses when nothing is on-chain", async () => {
    seedV2Task();
    const res = await escrowPOST(escrowReq({ action: "verify-funded", taskId: "task-1", txHash: TX }));
    expect(res.status).toBe(409);
    expect(tasks.get("task-1")!.escrowTxHash).toBeNull();
  });

  it("ACCEPT-SWAP: books the old recipient’s deposit and ends the replacement claim", async () => {
    // Chain holds an escrow for CLAIMANT, but the task's claimant has changed.
    seedV2Task({ claimant: ATTACKER });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(9999999999), status: 1 };
    chain.eventTx = TX;
    const res = await escrowPOST(escrowReq({ action: "verify-funded", taskId: "task-1", txHash: TX }));
    expect(res.status).toBe(200);
    expect(tasks.get("task-1")).toMatchObject({ escrowTxHash: TX, claimant: null, status: "open" });
  });

  it("recovers a verified deposit when there is no claimant and exposes the refund", async () => {
    seedV2Task({ claimant: null, status: "open" });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(1), status: 1 };
    chain.eventTx = TX;
    const funding = await escrowPOST(escrowReq({ action: "verify-funded", taskId: "task-1" }));
    expect(await funding.json()).toMatchObject({ funded: true });
    const refund = await escrowPOST(escrowReq({ action: "prepare-refund", taskId: "task-1" }));
    expect(refund.status).toBe(200);
    expect(tasks.get("task-1")!.claimant).toBeNull();
  });

  it("prepares and verifies a refund for an old deposit without a locally booked funding hash", async () => {
    seedV2Task({ claimant: null, status: "expired" });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(1), status: 1 };
    const prepare = await escrowPOST(escrowReq({ action: "prepare-refund", taskId: "task-1" }));
    expect(prepare.status).toBe(200);
    chain.record.status = 3;
    chain.eventTx = TX;
    const verified = await escrowPOST(escrowReq({ action: "verify-refunded", taskId: "task-1" }));
    expect(await verified.json()).toMatchObject({ refunded: true });
    expect(tasks.get("task-1")).toMatchObject({ escrowV2RefundTx: TX });
  });

  it("wrong funder (a stranger funded, keeping release control) fails closed", async () => {
    seedV2Task();
    chain.record = { funder: ATTACKER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(9999999999), status: 1 };
    chain.eventTx = TX;
    const res = await escrowPOST(escrowReq({ action: "verify-funded", taskId: "task-1", txHash: TX }));
    expect(res.status).toBe(409);
  });

  it("wrong amount fails closed", async () => {
    seedV2Task();
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(1), deadline: BigInt(9999999999), status: 1 };
    chain.eventTx = TX;
    const res = await escrowPOST(escrowReq({ action: "verify-funded", taskId: "task-1", txHash: TX }));
    expect(res.status).toBe(409);
  });

  it("verified funding pins contract address + version + the CHAIN's event tx", async () => {
    seedV2Task();
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(9999999999), status: 1 };
    chain.eventTx = TX;
    const res = await escrowPOST(escrowReq({ action: "verify-funded", taskId: "task-1" }));
    expect(res.status).toBe(200);
    const t = tasks.get("task-1")!;
    expect(t.escrowTxHash).toBe(TX);
    expect(t.escrowV2Address).toBe(CONTRACT);
    expect(t.escrowV2Version).toBe(3);
    // Idempotent second report
    const res2 = await escrowPOST(escrowReq({ action: "verify-funded", taskId: "task-1", txHash: TX }));
    expect((await res2.json()).already).toBe(true);
  });

  it("does not award completion for a confirmed payout without accepted proof", async () => {
    seedV2Task({ escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(9999999999), status: 2 };
    chain.eventTx = TX;
    const result = await escrowPOST(escrowReq({ action: "verify-released", taskId: "task-1" }));
    expect(result.status).toBe(409);
    expect(recordCompletion).not.toHaveBeenCalled();
    expect(tasks.get("task-1")?.settlementTx).toBeFalsy();
  });

  it("verify-released refuses while the chain still shows Funded — nothing books", async () => {
    seedV2Task({ escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(9999999999), status: 1 };
    const res = await escrowPOST(escrowReq({ action: "verify-released", taskId: "task-1", txHash: TX }));
    expect(res.status).toBe(409);
    expect(recordCompletion).not.toHaveBeenCalled();
    expect(tasks.get("task-1")!.settlementTx).toBeNull();
  });

  it("verify-released books USDC exactly once on chain-shown Released", async () => {
    seedV2Task({ status: "completed", verificationResult: { verdict: "pass" }, proofSubmissionId: "accepted-proof", paymentClaim: { claimId: null, recipient: CLAIMANT, proofSubmissionId: "accepted-proof" }, escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(9999999999), status: 2 };
    chain.eventTx = "0x" + "cd".repeat(32);
    const res = await escrowPOST(escrowReq({ action: "verify-released", taskId: "task-1" }));
    expect(res.status).toBe(200);
    const t = tasks.get("task-1")!;
    expect(t.status).toBe("completed");
    expect(t.settlementTx).toBe("0x" + "cd".repeat(32));
    expect(recordCompletion).toHaveBeenCalledTimes(1);
    expect(recordCompletion).toHaveBeenCalledWith(CLAIMANT, 5, 0.75, "orb", true);
    // Idempotent: a second report cannot double-book.
    const res2 = await escrowPOST(escrowReq({ action: "verify-released", taskId: "task-1" }));
    expect((await res2.json()).already).toBe(true);
    expect(recordCompletion).toHaveBeenCalledTimes(1);
  });

  it("verify-refunded terminalizes the task on chain-shown Refunded, never as completed", async () => {
    seedV2Task({ escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(1), status: 3 };
    chain.eventTx = "0x" + "ef".repeat(32);
    const res = await escrowPOST(escrowReq({ action: "verify-refunded", taskId: "task-1" }));
    expect(res.status).toBe(200);
    const t = tasks.get("task-1")!;
    expect(t.status).toBe("expired");
    expect(t.escrowV2RefundTx).toBe("0x" + "ef".repeat(32));
    expect(recordCompletion).not.toHaveBeenCalled();
  });

  it("refund-expired sweep requires the cron secret", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret");
    seedV2Task({ escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    const res = await escrowPOST(escrowReq({ action: "refund-expired", taskId: "task-1" }));
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// R2 finding 2, 14 Oct 2026: GET ?taskId= and prepare-refund named the funder
// and the recipient to anyone. Production held no funded v2 task that day, so
// it did not leak yet; the path was open. Wallet fields now go to a signed-in
// party only (the poster, the claimant, the funder or the recipient).
// ---------------------------------------------------------------------------
describe("escrow wallets reach a signed-in party only", () => {
  // Exactly 40 hex: the escrow task id is 64 hex (bytes32), a hash, not a wallet.
  const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
  // The route reads req.nextUrl, which a plain Request does not have.
  const nget = (taskId: string) => new NextRequest(`http://localhost/api/escrow-v2?taskId=${taskId}`) as never;
  const wallets = (text: string) => (text.match(ADDRESS) ?? []).map((w) => w.toLowerCase()).filter((w) => w !== CONTRACT.toLowerCase());
  const names = (text: string) => [POSTER, CLAIMANT].filter((w) => text.toLowerCase().includes(w.toLowerCase()));

  it("GET ?taskId: signed out and a signed-in stranger read the state, never a wallet", async () => {
    seedV2Task({ escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(1), status: 1 };
    for (const who of [null, ATTACKER]) {
      viewer.wallet = who;
      const res = await escrowGET(nget("task-1"));
      const text = await res.clone().text();
      expect(wallets(text), String(who)).toEqual([]);
      expect(names(text), String(who)).toEqual([]);
      const body = await res.json();
      expect(body.record).toMatchObject({ amount: "5000000", status: 1, refundable: true });
      expect(body.record.funder).toBeUndefined();
      expect(body.record.recipient).toBeUndefined();
    }
  });

  it("GET ?taskId: the poster and the claimant read both wallets", async () => {
    seedV2Task({ escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(1), status: 1 };
    for (const who of [POSTER, CLAIMANT.toLowerCase()]) {
      viewer.wallet = who;
      const body = await (await escrowGET(nget("task-1"))).json();
      expect(body.record).toMatchObject({ funder: POSTER, recipient: CLAIMANT });
    }
  });

  it("prepare-refund names the funder to a party only; the refund payload is the same for all", async () => {
    seedV2Task({ escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(1), status: 1 };
    viewer.wallet = null;
    const anon = await escrowPOST(escrowReq({ action: "prepare-refund", taskId: "task-1" }));
    expect(anon.status).toBe(200);
    const anonText = await anon.clone().text();
    expect(wallets(anonText)).toEqual([]);
    expect(names(anonText)).toEqual([]);
    const anonBody = await anon.json();
    expect(anonBody.funder).toBeUndefined();
    viewer.wallet = POSTER;
    const own = await (await escrowPOST(escrowReq({ action: "prepare-refund", taskId: "task-1" }))).json();
    expect(own.funder).toBe(POSTER);
    expect(own.payload).toEqual(anonBody.payload);
  });
});

// FAVOUR11 cold review, finding 1 (8 Dec 2026). The V2_1 escrow pays the wallet
// bound at fund time. If the favour later has another claimant, the poster must
// not be handed a release that pays the first wallet for the second one's work.
describe("class 9 — release pays only the current claimant", () => {
  it("prepare-release refuses when the bound recipient is not the current claimant", async () => {
    seedV2Task({ claimant: ATTACKER, escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(2_000_000_000), status: 1 };
    const res = await escrowPOST(escrowReq({ action: "prepare-release", taskId: "task-1", poster: POSTER }));
    expect(res.status).toBe(409);
    expect(await res.json()).not.toHaveProperty("payload");
  });

  it("prepare-release refuses when nobody holds the favour", async () => {
    seedV2Task({ claimant: null, status: "open", escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(2_000_000_000), status: 1 };
    const res = await escrowPOST(escrowReq({ action: "prepare-release", taskId: "task-1", poster: POSTER }));
    expect(res.status).toBe(409);
  });

  it("prepare-release waits for a verified proof even when the recipient matches", async () => {
    seedV2Task({ escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(2_000_000_000), status: 1 };
    const res = await escrowPOST(escrowReq({ action: "prepare-release", taskId: "task-1", poster: POSTER, proofSubmissionId: null }));
    expect(res.status).toBe(409);
  });

  it("prepare-release still builds the release for the bound claimant", async () => {
    seedV2Task({ status: "completed", verificationResult: { verdict: "pass" }, proofSubmissionId: "accepted-proof", escrowTxHash: TX, escrowV2Address: CONTRACT, escrowV2Version: 3 });
    chain.record = { funder: POSTER, recipient: CLAIMANT, amount: BigInt(5_000_000), deadline: BigInt(2_000_000_000), status: 1 };
    const res = await escrowPOST(escrowReq({ action: "prepare-release", taskId: "task-1", poster: POSTER, proofSubmissionId: "accepted-proof" }));
    expect(res.status).toBe(200);
    expect((await res.json()).payload).toBeTruthy();
  });
});
