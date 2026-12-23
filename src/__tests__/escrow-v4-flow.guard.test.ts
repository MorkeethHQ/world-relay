/**
 * ADVERSARIAL GUARD: the FavourPots rail (version 4) inside /api/escrow-v2, plus the switch-over.
 *
 * Classes covered:
 *   A. ROUTING — pinned V2_1 tasks (version 3) stay on V2_1; unpinned tasks fund on v4; an
 *      unpinned task whose V2_1 funding was already signed finishes on V2_1.
 *   B. FUND — poster-only, open or claimed, 0.1 USDC works, below 0.1 refused, releaser = server key,
 *      payload targets Permit2 then FavourPots.
 *   C. MARK-FUNDED ONLY ON CHAIN TRUTH — wrong funder / amount / releaser / no event => refused.
 *   D. RELEASE — poster-only payload to the claimant; review-release needs ADMIN_SECRET; booking
 *      happens once and fees are withdrawn after the payout.
 *   E. REFUND — only after the deadline, only when the chain shows Refunded.
 *   F. FEE LINE — the pay screen shows the pinned fee.
 *
 * Chain reads/writes are mocked at the module boundary; route logic, ids and builders are real.
 */
import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { decodeFunctionData } from "viem";
import { NextRequest } from "next/server";

const chain = vi.hoisted(() => ({
  readFails: false,
  v2Record: null as null | { status: number; amount?: bigint; recipient?: string; funder?: string; deadline?: bigint },
  favour: null as null | {
    funder: string; deadline: bigint; feeBps: number; status: number; releaser: string; token: string; amount: bigint;
  },
  eventTx: null as string | null,
  released: [] as Array<{ id: string; to: string }>,
  withdrawn: 0,
  existingPotsAddress: null as string | null,
  payout: null as null | { recipient: string; net: bigint; fee: bigint },
}));

const OPERATOR = "0x1101158041Fd96f21CBcbb0E752a9A2303E6D70e";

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

vi.mock("@/lib/escrow-v2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/escrow-v2")>();
  return { ...actual, getEscrowV2Record: vi.fn(async (_id: string, address?: string) =>
      address?.toLowerCase() === actual.ORIGINAL_ESCROW_V2_ADDRESS.toLowerCase() ? { status: 0 } : chain.v2Record ?? { status: 0 }), findEscrowV2EventTx: vi.fn(async () => null) };
});

vi.mock("@/lib/escrow-refund-attempt", () => ({
  refundRetryReady: async () => true,
  readRefundAttempt: async () => ({ pending: false, hash: null, raw: null, retryAt: 0 }),
  reserveRefundAttempt: async () => "pending:fixture",
  saveRefundHash: async () => true,
  refundSubmissionHashes: async () => [],
}));

vi.mock("@/lib/favour-pots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/favour-pots")>();
  return {
    ...actual,
    operatorAddress: () => OPERATOR,
    favourPotsAddress: () => process.env.NEXT_PUBLIC_FAVOUR_POTS_ADDRESS ?? actual.favourPotsAddress(),
    currentFeeBps: async () => 250,
    getFavourRecord: vi.fn(async (_id: string, address?: string) =>
      chain.readFails ? null : !chain.existingPotsAddress || chain.existingPotsAddress.toLowerCase() === address?.toLowerCase()
        ? chain.favour ?? { status: 0 } : { status: 0 }),
    findPotsEventTx: vi.fn(async () => chain.eventTx),
    verifyPotsReceipt: vi.fn(async () => false),
    readFavourPayout: vi.fn(async () => chain.payout),
    serverReleaseFavour: vi.fn(async (id: string, to: string) => {
      chain.released.push({ id, to });
      return "0x" + "cd".repeat(32);
    }),
    serverRefundFavour: vi.fn(async (_id, _address, _save, reserve) => (
      await reserve() ? "0x" + "ef".repeat(32) : null
    )),
    withdrawFeesBestEffort: vi.fn(async () => {
      chain.withdrawn++;
      return null;
    }),
  };
});

const pause = vi.hoisted(() => ({ open: true, parked: new Map<string, Record<string, unknown>>() }));
vi.mock("@/lib/server-payouts", () => ({
  serverPayoutsOpen: async () => pause.open,
  parkPayout: async (ref: string, data: Record<string, unknown>) => { if (!pause.parked.has(ref)) pause.parked.set(ref, data); return true; },
  unparkPayout: async (ref: string) => { pause.parked.delete(ref); },
}));

type StoredTask = Record<string, unknown> & { id: string };
const tasks = new Map<string, StoredTask>();
vi.mock("@/lib/store", () => ({
  getTask: async (id: string) => tasks.get(id),
  lockPaymentClaim: async (id: string, expected: { claimant: string; proofSubmissionId: string | null }) => {
    const t = tasks.get(id);
    if (!t || t.settlementTx || t.escrowV2RefundTx || String(t.claimant).toLowerCase() !== expected.claimant.toLowerCase()) return null;
    if (t.status !== "completed" || (t.verificationResult as { verdict?: string } | null)?.verdict !== "pass" || expected.proofSubmissionId !== (t.proofSubmissionId ?? null)) return null;
    t.paymentClaim = { claimId: t.claimId ?? null, recipient: t.claimant, proofSubmissionId: expected.proofSubmissionId };
    return t;
  },
  listTasks: async () => Array.from(tasks.values()),
  markEscrowV2Funded: async (id: string, info: { contractAddress: string; version: number; fundTxHash: string }) => {
    const t = tasks.get(id);
    if (!t || t.rewardType !== "usdc-v2") return null;
    if (t.escrowTxHash && t.escrowV2Address) return t;
    Object.assign(t, { escrowTxHash: info.fundTxHash, escrowV2Address: info.contractAddress, escrowV2Version: info.version });
    return t;
  },
  recordUnmatchedEscrowPayout: async () => {},
  markEscrowV2Settled: async (task: { id: string }, tx: string) => {
    const t = tasks.get(task.id);
    if (!t || !t.escrowV2Address) return null;
    Object.assign(t, { status: "completed", settlementTx: tx });
    return t;
  },
  markEscrowV2Refunded: async (expected: StoredTask, tx: string) => {
    const t = tasks.get(expected.id);
    if (!t || !t.escrowV2Address) return null;
    Object.assign(t, { escrowV2RefundTx: tx, status: "expired" });
    return t;
  },
}));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ ok: true }), getClientIp: () => "127.0.0.1" }));
vi.mock("@/lib/session", () => ({ ownershipError: () => null, ownerRefusal: () => null, getAuthedAddress: vi.fn(() => null) }));
import { getAuthedAddress } from "@/lib/session";
const recordCompletion = vi.fn(async () => ({}));
vi.mock("@/lib/reputation", () => ({
  recordCompletion: (...a: unknown[]) => (recordCompletion as (...x: unknown[]) => unknown)(...a),
  getReputation: async () => ({ currentStreak: 0 }),
}));
vi.mock("@/lib/proof-of-favour", () => ({
  recordFavourCompleted: async () => {},
  recordFundingReward: async () => {},
  completionPointsFor: () => 15,
}));
vi.mock("@/lib/notifications", () => ({ notifyPaymentReleased: async () => {} }));
vi.mock("@/lib/notifications-store", () => ({ addNotification: async () => {} }));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));

import { GET, POST } from "@/app/api/escrow-v2/route";
import { favourIdFor, favourKey, favourPotsAddress, FAVOUR_POTS_VERSION } from "@/lib/favour-pots";
import { FAVOUR_POTS_ABI } from "@/lib/favour-pots-v3";
import { PERMIT2_ADDRESS, escrowV2Address } from "@/lib/escrow-v2";
import { USDC_ADDRESS } from "@/lib/contracts";

const POSTER = "0xAAaAaAaaAaAaAaaAaAAAAAAAAaaaAAAAAAAAaaaa";
const HELPER = "0x3648b7f52f8f1dff9c412c032271cf3f386b4443";
const TX = "0x" + "ab".repeat(32);

const post = (body: Record<string, unknown>) =>
  POST(new NextRequest("http://localhost/api/escrow-v2", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as never);
const get = (taskId?: string) => GET(new NextRequest(`http://localhost/api/escrow-v2${taskId ? `?taskId=${taskId}` : ""}`) as never);

function seed(over: Record<string, unknown> = {}) {
  const t = {
    id: "fav-1", poster: POSTER, claimant: null, status: "open", rewardType: "usdc-v2", bountyUsdc: 0.1,
    description: "try my app and say what confused you", deadline: new Date(Date.now() + 24 * 3600_000).toISOString(),
    escrowTxHash: null, escrowV2Address: null, escrowV2Version: null, escrowV2RefundTx: null, settlementTx: null,
    pendingRelease: false, verificationResult: null, claimantVerification: null, ...over,
  };
  tasks.set(t.id, t as StoredTask);
  return t;
}
const funded = (over: Record<string, unknown> = {}) => ({
  funder: POSTER, deadline: BigInt(Math.floor(Date.now() / 1000) + 3600), feeBps: 250, status: 1,
  releaser: OPERATOR, token: USDC_ADDRESS, amount: BigInt(100_000), ...over,
});

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("ESCROW_V2_ENABLED", "1");
  vi.stubEnv("FAVOUR_RAIL", "v4");
  vi.stubEnv("ADMIN_SECRET", "s3cret-admin");
  tasks.clear();
  fundingIntents.clear();
  Object.assign(chain, { readFails: false, v2Record: null, favour: null, eventTx: null, released: [], withdrawn: 0, existingPotsAddress: null, payout: { recipient: HELPER, net: BigInt("97500"), fee: BigInt("2500") } });
  recordCompletion.mockClear();
});

describe("A. routing and switch-over", () => {
  it.each([3, 4])("keeps refunds available on rail %s while new funding is off", async (version) => {
    vi.stubEnv("ESCROW_V2_ENABLED", "");
    seed({ escrowTxHash: TX, escrowV2Version: version, escrowV2Address: version === 4 ? favourPotsAddress() : escrowV2Address() });
    chain.v2Record = { status: 1, amount: BigInt("100000"), recipient: HELPER, funder: POSTER, deadline: BigInt("1") };
    chain.favour = funded({ deadline: BigInt("1") });
    expect((await get()).status).toBe(404);
    expect((await post({ action: "prepare-refund", taskId: "fav-1" })).status).toBe(200);
  });

  it("does not use the current default for a funded row with missing binding details", async () => {
    seed({ escrowTxHash: TX, escrowV2Version: null });
    expect((await get("fav-1")).status).toBe(409);
    expect((await post({ action: "prepare-refund", taskId: "fav-1" })).status).toBe(409);
  });

  it("rail info: new fundings go to FavourPots with the fee and 0.1 minimum", async () => {
    const r = await (await get()).json();
    expect(r.rail).toBe(4);
    expect(r.contract).toBe(favourPotsAddress());
    expect(r.feeBps).toBe(250);
    expect(r.minUsd).toBe(0.1);
  });

  it("FAVOUR_RAIL=v2 rolls new fundings back to V2_1 in one line", async () => {
    vi.stubEnv("FAVOUR_RAIL", "v2");
    const r = await (await get()).json();
    expect(r.contract).toBe(escrowV2Address());
    expect(r.rail).toBeUndefined();
  });

  it("a task PINNED to V2_1 keeps the V2_1 path (release payload targets V2_1, not FavourPots)", async () => {
    seed({ status: "completed", verificationResult: { verdict: "pass" }, proofSubmissionId: "approved-proof", claimant: HELPER, escrowTxHash: TX, escrowV2Address: escrowV2Address(), escrowV2Version: 3 });
    chain.v2Record = { status: 1, amount: BigInt(100_000), recipient: HELPER, funder: POSTER, deadline: BigInt(0) };
    const res = await post({ action: "prepare-release", taskId: "fav-1", poster: POSTER, proofSubmissionId: "approved-proof" });
    const body = await res.json();
    expect(body.rail).toBeUndefined();
    expect(body.payload.transactions[0].to.toLowerCase()).toBe(escrowV2Address().toLowerCase());
  });

  it("keeps a confirmed FavourPots deposit visible while older intake is selected", async () => {
    vi.stubEnv("FAVOUR_RAIL", "v2");
    seed();
    chain.favour = funded();
    const response = await get("fav-1");
    const result = await response.json();
    expect(result).toMatchObject({ rail: FAVOUR_POTS_VERSION, record: { status: 1 } });
  });

  it("discovers a confirmed deposit on the original proxy after an address rotation", async () => {
    const original = favourPotsAddress();
    seed();
    chain.favour = funded();
    chain.existingPotsAddress = original;
    vi.stubEnv("NEXT_PUBLIC_FAVOUR_POTS_ADDRESS", "0x" + "99".repeat(20));
    const result = await (await get("fav-1")).json();
    expect(result).toMatchObject({ address: original, record: { status: 1 } });
  });

  it("keeps an issued funding target after intake and configured address change", async () => {
    seed();
    const first = await post({ action: "prepare-fund", taskId: "fav-1", poster: POSTER });
    expect(first.status).toBe(200);
    const oldAddress = (await first.json()).contract;
    vi.stubEnv("FAVOUR_RAIL", "v2");
    vi.stubEnv("NEXT_PUBLIC_FAVOUR_POTS_ADDRESS", "0x" + "99".repeat(20));
    expect(await (await get("fav-1")).json()).toMatchObject({ rail: 4, address: oldAddress });
    chain.favour = funded();
    chain.eventTx = TX;
    expect(await (await post({ action: "verify-funded", taskId: "fav-1" })).json()).toMatchObject({ funded: true });
    expect(tasks.get("fav-1")?.escrowV2Address).toBe(oldAddress);
  });

  it("an unpinned task already funded on V2_1 before the switch finishes on V2_1", async () => {
    seed({ status: "claimed", claimant: HELPER });
    chain.v2Record = { status: 1, amount: BigInt(100_000), recipient: HELPER, funder: POSTER, deadline: BigInt(0) };
    const body = await (await get("fav-1")).json();
    expect(body.rail).toBeUndefined();
    expect(body.address.toLowerCase()).toBe(escrowV2Address().toLowerCase());
  });
});

describe("B. fund", () => {
  it("honours the configured outstanding escrow cap across both payment rails", async () => {
    vi.stubEnv("ESCROW_V2_MAX_CONCURRENT", "1");
    seed({ id: "older-open", escrowTxHash: TX, escrowV2Version: 3, escrowV2Address: escrowV2Address() });
    seed();
    expect((await post({ action: "prepare-fund", taskId: "fav-1", poster: POSTER })).status).toBe(429);
  });

  it("0.1 USDC: poster gets [permit2.approve, fundFavourWithPermit2] with the server key as releaser", async () => {
    seed();
    const res = await post({ action: "prepare-fund", taskId: "fav-1", poster: POSTER });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rail).toBe(4);
    const [approve, fund] = body.payload.transactions;
    expect(approve.to).toBe(PERMIT2_ADDRESS);
    expect(fund.to).toBe(favourPotsAddress());
    const d = decodeFunctionData({ abi: FAVOUR_POTS_ABI, data: fund.data });
    expect(d.functionName).toBe("fundFavourWithPermit2");
    const [key, token, amount, releaser] = d.args as readonly [string, string, bigint, string, bigint];
    expect(key).toBe(favourKey("fav-1"));
    expect(token).toBe(USDC_ADDRESS);
    expect(amount).toBe(BigInt(100_000));
    expect(releaser).toBe(OPERATOR);
    expect(body.feeLine).toContain("2.5%");
    expect(body.favourId).toBe(favourIdFor(POSTER, "fav-1"));
  });

  it("can fund while open (no helper yet) and while claimed", async () => {
    seed({ status: "claimed", claimant: HELPER });
    expect((await post({ action: "prepare-fund", taskId: "fav-1", poster: POSTER })).status).toBe(200);
  });

  it("below 0.1 USDC is refused", async () => {
    seed({ bountyUsdc: 0.09 });
    const res = await post({ action: "prepare-fund", taskId: "fav-1", poster: POSTER });
    expect(res.status).toBe(400);
  });

  it("only the poster can fund", async () => {
    seed();
    expect((await post({ action: "prepare-fund", taskId: "fav-1", poster: HELPER })).status).toBe(403);
  });

  it("refuses when the on-chain slot is taken", async () => {
    seed();
    chain.favour = funded();
    expect((await post({ action: "prepare-fund", taskId: "fav-1", poster: POSTER })).status).toBe(409);
  });
});

describe("C. verify-funded follows the chain only", () => {
  it("nothing on-chain => refused", async () => {
    seed();
    expect((await post({ action: "verify-funded", taskId: "fav-1" })).status).toBe(409);
  });
  it("wrong funder, amount or releaser => refused", async () => {
    seed();
    chain.eventTx = TX;
    for (const bad of [{ funder: HELPER }, { amount: BigInt(99_999) }, { releaser: HELPER }]) {
      chain.favour = funded(bad);
      expect((await post({ action: "verify-funded", taskId: "fav-1" })).status).toBe(409);
    }
  });
  it("record ok but no event => refused", async () => {
    seed();
    chain.favour = funded();
    expect((await post({ action: "verify-funded", taskId: "fav-1" })).status).toBe(409);
  });
  it("record + event => pinned to FavourPots version 4", async () => {
    seed();
    chain.favour = funded();
    chain.eventTx = TX;
    const body = await (await post({ action: "verify-funded", taskId: "fav-1" })).json();
    expect(body.funded).toBe(true);
    const t = tasks.get("fav-1")!;
    expect(t.escrowV2Version).toBe(FAVOUR_POTS_VERSION);
    expect(t.escrowV2Address).toBe(favourPotsAddress());
    expect(t.escrowTxHash).toBe(TX);
  });
});

describe("D. release", () => {
  const pinned = { status: "completed", verificationResult: { verdict: "pass" }, proofSubmissionId: "approved-proof", claimant: HELPER, escrowTxHash: TX, escrowV2Address: "", escrowV2Version: 4 };
  beforeEach(() => { pinned.escrowV2Address = favourPotsAddress(); });

  it("poster gets releaseFavour(id, claimant)", async () => {
    seed(pinned);
    chain.favour = funded();
    const body = await (await post({ action: "prepare-release", taskId: "fav-1", poster: POSTER, recipient: HELPER, proofSubmissionId: "approved-proof" })).json();
    const d = decodeFunctionData({ abi: FAVOUR_POTS_ABI, data: body.payload.transactions[0].data });
    expect(d.functionName).toBe("releaseFavour");
    const [rid, rto] = d.args as readonly [string, string];
    expect(rid).toBe(favourIdFor(POSTER, "fav-1"));
    expect(rto.toLowerCase()).toBe(HELPER.toLowerCase());
  });

  it("no helper yet => cannot release", async () => {
    seed({ ...pinned, claimant: null });
    chain.favour = funded();
    expect((await post({ action: "prepare-release", taskId: "fav-1", poster: POSTER })).status).toBe(400);
  });

  it("review-release needs the admin secret", async () => {
    seed(pinned);
    chain.favour = funded();
    expect((await post({ action: "review-release", taskId: "fav-1", secret: "wrong" })).status).toBe(401);
    expect(chain.released).toHaveLength(0);
  });

  it("review-release with the secret: server pays the claimant, books once, withdraws fees", async () => {
    seed(pinned);
    chain.favour = funded();
    const body = await (await post({ action: "review-release", taskId: "fav-1", secret: "s3cret-admin", proofSubmissionId: "approved-proof" })).json();
    expect(body.released).toBe(true);
    expect(chain.released).toEqual([{ id: favourIdFor(POSTER, "fav-1"), to: HELPER }]);
    expect(recordCompletion).toHaveBeenCalledTimes(1);
    expect(chain.withdrawn).toBe(1);
  });

  describe("while server payouts are paused", () => {
    const release = () => post({ action: "review-release", taskId: "fav-1", secret: "s3cret-admin", proofSubmissionId: "approved-proof" });
    beforeEach(() => { pause.open = false; pause.parked.clear(); seed(pinned); chain.favour = funded(); });
    afterEach(() => { pause.open = true; });

    it("the operator release is listed, sends nothing, and pays once after opening", async () => {
      const { payWaitingRelease } = await import("@/app/api/escrow-v2/v4");
      for (let i = 0; i < 3; i++) {
        const res = await release();
        expect([res.status, (await res.json()).released]).toEqual([202, false]);
      }
      expect([chain.released.length, [...pause.parked.keys()]]).toEqual([0, ["pots:fav-1"]]);
      expect(tasks.get("fav-1")?.settlementTx).toBeFalsy();
      pause.open = true;
      expect(await payWaitingRelease("fav-1", "approved-proof")).toBe(true);
      expect(await payWaitingRelease("fav-1", "approved-proof")).toBe(true); // already paid: only reads
      expect([chain.released.length, pause.parked.size]).toEqual([1, 0]);
    });

    it("a waiting release whose send landed but lost its reply is booked, not sent again", async () => {
      const { payWaitingRelease } = await import("@/app/api/escrow-v2/v4");
      await release();
      pause.open = true;
      const pots = await import("@/lib/favour-pots");
      vi.mocked(pots.serverReleaseFavour).mockRejectedValueOnce(new Error("reply lost"));
      await expect(payWaitingRelease("fav-1", "approved-proof")).rejects.toThrow("reply lost");
      expect(pause.parked.size).toBe(1);
      chain.favour = funded({ status: 2 });
      chain.eventTx = TX;
      expect(await payWaitingRelease("fav-1", "approved-proof")).toBe(true);
      expect([chain.released.length, pause.parked.size]).toEqual([0, 0]);
    });

    it("a waiting release never pays a proof the operator did not approve, and an unread chain keeps it", async () => {
      const { payWaitingRelease } = await import("@/app/api/escrow-v2/v4");
      await release();
      pause.open = true;
      chain.readFails = true;
      expect(await payWaitingRelease("fav-1", "approved-proof")).toBe(false);
      expect(pause.parked.size).toBe(1);
      chain.readFails = false;
      Object.assign(tasks.get("fav-1")!, { proofSubmissionId: "another-proof" });
      expect(await payWaitingRelease("fav-1", "approved-proof")).toBe(false);
      expect(chain.released.length).toBe(0);
    });

    it("the poster can still pay from their own wallet and reclaim after the deadline", async () => {
      const pay = await post({ action: "prepare-release", taskId: "fav-1", poster: POSTER, recipient: HELPER, proofSubmissionId: "approved-proof" });
      expect((await pay.json()).payload).toBeTruthy();
      chain.favour = funded({ deadline: BigInt(Math.floor(Date.now() / 1000) - 10) });
      expect((await (await post({ action: "prepare-refund", taskId: "fav-1" })).json()).payload).toBeTruthy();
    });
  });

  it("reports a confirmed payout without accepted proof as needing reconciliation", async () => {
    seed({ ...pinned, status: "claimed", verificationResult: null });
    chain.favour = funded({ status: 2 });
    chain.eventTx = TX;
    const result = await post({ action: "verify-released", taskId: "fav-1" });
    expect(result.status).toBe(409);
    expect(recordCompletion).not.toHaveBeenCalled();
    expect(tasks.get("fav-1")?.settlementTx).toBeFalsy();
  });

  it("does not credit the listed helper when the confirmed payout names a different recipient", async () => {
    seed({ ...pinned, paymentClaim: { claimId: null, recipient: HELPER, proofSubmissionId: "approved-proof" } });
    chain.favour = funded({ status: 2 });
    chain.eventTx = TX;
    chain.payout = { recipient: POSTER, net: BigInt("97500"), fee: BigInt("2500") };
    expect((await post({ action: "verify-released", taskId: "fav-1" })).status).toBe(409);
    expect(recordCompletion).not.toHaveBeenCalled();
  });

  it("verify-released only when the chain shows Released and an event exists", async () => {
    seed({ ...pinned, paymentClaim: { claimId: null, recipient: HELPER, proofSubmissionId: "approved-proof" } });
    chain.favour = funded();
    expect((await post({ action: "verify-released", taskId: "fav-1" })).status).toBe(409);
    chain.favour = funded({ status: 2 });
    expect((await post({ action: "verify-released", taskId: "fav-1" })).status).toBe(409);
    chain.eventTx = TX;
    const body = await (await post({ action: "verify-released", taskId: "fav-1" })).json();
    expect(body.released).toBe(true);
    expect(tasks.get("fav-1")!.status).toBe("completed");
    expect(chain.withdrawn).toBe(1);
  });
});

describe("Existing funded escrows during a deployment", () => {
  const storedContract = "0x1111111111111111111111111111111111111111";
  const pinnedTask = { status: "completed", verificationResult: { verdict: "pass" }, proofSubmissionId: "approved-proof", claimant: HELPER, escrowTxHash: TX,
    escrowV2Address: storedContract, escrowV2Version: FAVOUR_POTS_VERSION };

  it("requires an explicit rail choice to start new FavourPots funding", async () => {
    vi.stubEnv("FAVOUR_RAIL", undefined);
    const info = await (await get()).json();
    expect(info.rail).toBeUndefined();
    expect(info.contract).toBe(escrowV2Address());
  });

  it("keeps the stored contract for both operator release and refund with older intake selected", async () => {
    vi.stubEnv("FAVOUR_RAIL", "v2");
    const pots = await import("@/lib/favour-pots");
    const { refundExpiredV4 } = await import("@/app/api/escrow-v2/v4");
    seed(pinnedTask);
    chain.favour = funded({ deadline: BigInt(Math.floor(Date.now() / 1000) - 10) });
    const payout = await post({ action: "review-release", taskId: "fav-1", secret: "s3cret-admin", proofSubmissionId: "approved-proof" });
    expect(payout.status).toBe(200);
    expect(pots.serverReleaseFavour).toHaveBeenLastCalledWith(favourIdFor(POSTER, "fav-1"), HELPER, storedContract, { ref: "pots:fav-1", units: expect.any(BigInt) });
    expect(pots.withdrawFeesBestEffort).toHaveBeenLastCalledWith(storedContract);
    seed(pinnedTask);
    const task = tasks.get("fav-1")! as unknown as import("@/lib/types").Task;
    vi.mocked(pots.verifyPotsReceipt).mockResolvedValueOnce(true);
    expect(await refundExpiredV4(task)).not.toBeNull();
    expect(pots.serverRefundFavour).toHaveBeenLastCalledWith(favourIdFor(POSTER, "fav-1"), storedContract, expect.any(Function), expect.any(Function));
  });
});

describe("E. refund", () => {
  it("not before the deadline; after it the payload refunds by id", async () => {
    seed({ status: "open", escrowTxHash: TX, escrowV2Address: favourPotsAddress(), escrowV2Version: 4 });
    chain.favour = funded();
    expect((await post({ action: "prepare-refund", taskId: "fav-1" })).status).toBe(409);
    chain.favour = funded({ deadline: BigInt(Math.floor(Date.now() / 1000) - 10) });
    const body = await (await post({ action: "prepare-refund", taskId: "fav-1" })).json();
    const d = decodeFunctionData({ abi: FAVOUR_POTS_ABI, data: body.payload.transactions[0].data });
    expect(d.functionName).toBe("refundFavour");
  });

  it("verify-refunded only on chain Refunded + event", async () => {
    seed({ status: "open", escrowTxHash: TX, escrowV2Address: favourPotsAddress(), escrowV2Version: 4 });
    chain.favour = funded({ status: 3 });
    expect((await post({ action: "verify-refunded", taskId: "fav-1" })).status).toBe(409);
    chain.eventTx = TX;
    expect((await (await post({ action: "verify-refunded", taskId: "fav-1" })).json()).refunded).toBe(true);
  });
});

describe("F. fee line on the pay screen", () => {
  it("GET state shows the helper's net and the 2.5% fee", async () => {
    seed({ bountyUsdc: 1 });
    const body = await (await get("fav-1")).json();
    expect(body.rail).toBe(4);
    expect(body.feeLine).toBe("Helper receives $0.975. FAVOUR fee 2.5% ($0.025) is taken at payout, never on deposit or refund.");
    expect(body.netToHelper).toBe("975000");
  });
});

it("shows a guest the paid status and keeps the FavourPots settlement private", async () => {
  seed({ status: "completed", escrowTxHash: TX, settlementTx: TX, escrowV2PaidUsdc: 0.0975,
    escrowV2Address: favourPotsAddress(), escrowV2Version: FAVOUR_POTS_VERSION });
  chain.favour = { ...funded(), status: 2 };
  const body = await (await get("fav-1")).json();
  expect(body.record.status).toBe(2);
  for (const key of ["paidUsdc", "netToHelper", "feeLine", "feeBps", "address", "favourId"]) {
    expect(body).not.toHaveProperty(key);
  }
  expect(body.record).not.toHaveProperty("amount");
});

it("shows the poster the settled FavourPots split that a guest cannot see", async () => {
  seed({ status: "completed", escrowTxHash: TX, settlementTx: TX, escrowV2PaidUsdc: 0.0975,
    escrowV2Address: favourPotsAddress(), escrowV2Version: FAVOUR_POTS_VERSION });
  chain.favour = { ...funded(), status: 2 };
  const req = new NextRequest("http://localhost/api/escrow-v2?taskId=fav-1");
  vi.mocked(getAuthedAddress).mockReturnValueOnce(POSTER);
  const body = await (await GET(req as never)).json();
  expect(body.netToHelper).toBe("97500");
  expect(body.record.amount).toBe("100000");
});

it("keeps a refunded FavourPots favour private from a guest", async () => {
  seed({ status: "expired", escrowTxHash: TX, escrowV2RefundTx: TX,
    escrowV2Address: favourPotsAddress(), escrowV2Version: FAVOUR_POTS_VERSION });
  chain.favour = { ...funded(), status: 3 };
  const body = await (await get("fav-1")).json();
  expect(body.record.status).toBe(3);
  for (const key of ["netToHelper", "feeLine", "feeBps", "address", "favourId"]) expect(body).not.toHaveProperty(key);
  expect(body.record).not.toHaveProperty("amount");
});

it("fails closed for a guest when the chain read fails, with no receipt booked", async () => {
  seed({ status: "claimed", claimant: HELPER, escrowTxHash: TX,
    escrowV2Address: favourPotsAddress(), escrowV2Version: FAVOUR_POTS_VERSION });
  chain.readFails = true;
  const body = await (await get("fav-1")).json();
  expect(body.record).toBeNull();
  for (const key of ["netToHelper", "feeLine", "feeBps", "address", "favourId"]) expect(body).not.toHaveProperty(key);
});

it("treats a booked release receipt as settled even when the chain still reads funded", async () => {
  seed({ status: "completed", escrowTxHash: TX, settlementTx: TX, escrowV2PaidUsdc: 0.0975,
    escrowV2Address: favourPotsAddress(), escrowV2Version: FAVOUR_POTS_VERSION });
  chain.favour = funded();
  const body = await (await get("fav-1")).json();
  expect(body.record.status).toBe(1);
  for (const key of ["netToHelper", "feeLine", "feeBps", "address", "favourId"]) expect(body).not.toHaveProperty(key);
  expect(body.record).not.toHaveProperty("amount");
});

// FAVOUR18 cold review R2-1 (9 Dec 2026): a failed chain read came back as
// record: null, the same answer as "no escrow", so a closed favour whose deposit
// confirmed late could say "No money moved" while the USDC was held.
describe("R2-1. a failed chain read is never shown as no escrow", () => {
  it("flags readFailed when the chain read fails", async () => {
    seed({ status: "cancelled" });
    chain.readFails = true;
    const body = await (await get("fav-1")).json();
    expect(body.readFailed).toBe(true);
    expect(body.record).toBeNull();
  });
  it("no flag when the chain answers that there is no escrow", async () => {
    seed({ status: "cancelled" });
    const body = await (await get("fav-1")).json();
    expect(body.readFailed).toBeUndefined();
    expect(body.record).toBeNull();
  });
  it("no flag when the chain shows the deposit", async () => {
    seed({ status: "cancelled" });
    chain.favour = funded();
    const body = await (await get("fav-1")).json();
    expect(body.readFailed).toBeUndefined();
    expect(body.record).toMatchObject({ status: 1 });
  });
});
