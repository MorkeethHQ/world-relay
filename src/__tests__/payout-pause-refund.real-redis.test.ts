// A refund to the poster that is already on chain is saved while payouts are
// paused, and both people are told. Fake chain, throwaway Redis, no network.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { HAS_REDIS, startRedis } from "./helpers/throwaway-redis";

const HELPER = "0x" + "34".repeat(20), POSTER = "0x" + "56".repeat(20), USDC = "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1", REFUND = "0x" + "7".repeat(64);
const DAY = 86_400_000, FUNDED = 1, REFUNDED = 3;
const w = vi.hoisted(() => ({ redis: null as unknown, sends: [] as string[], status: 1, notes: [] as Array<{ userId: string; title: string; body: string }> }));
vi.mock("@/lib/redis", () => ({ getRedis: () => w.redis }));
vi.mock("@/lib/favour-pots", async (o) => ({ ...await o<typeof import("@/lib/favour-pots")>(),
  getFavourRecord: async () => ({ funder: POSTER, amount: BigInt(2_000_000), token: USDC, status: w.status, feeBps: 0, releaser: POSTER, deadline: BigInt(0) }),
  serverReleaseFavour: async () => { w.sends.push("release"); return "0xr"; },
  serverRefundFavour: async () => { w.sends.push("refund"); w.status = 3; return REFUND; },
  favourRefundRetryReady: async () => true,
  verifyPotsReceipt: async (hash: string) => w.status === 3 && hash === REFUND,
  findPotsEventTx: async () => (w.status === 3 ? REFUND : null), withdrawFeesBestEffort: async () => null }));
vi.mock("@/lib/notifications-store", () => ({ addNotification: async (n: { userId: string; title: string; body: string }) => { w.notes.push(n); } }));
vi.mock("@/lib/notifications", () => ({ notifyPaymentReleased: async () => {}, notifyClaimReminder: async () => {} }));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));
vi.mock("@/lib/sse", () => ({ broadcastEvent: async () => {} }));
vi.mock("@/lib/xmtp", () => ({ postToThread: async () => {}, postSettlementConfirmation: async () => {} }));

let db: Awaited<ReturnType<typeof startRedis>>, unreadable = false;
const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
beforeAll(async () => { if (HAS_REDIS) db = await startRedis(); });
afterAll(async () => { if (HAS_REDIS) await db.stop(); vi.unstubAllEnvs(); });
/** An approved payment waits behind the closed pause. */
const waits = async (deadlineAgo: number, parked = true) => {
  await db.raw("SET", "task:t1", JSON.stringify({ id: "t1", description: "Water the plants", poster: POSTER, claimant: HELPER, claimId: "c1", proofSubmissionId: "p1", bountyUsdc: 2, status: "completed", pendingRelease: true, onChainId: null, donOnChainId: null,
    rewardType: "usdc-v2", escrowTxHash: "0xf", escrowV2Address: "0x" + "99".repeat(20), escrowV2Version: 4, verificationResult: { verdict: "pass", confidence: 1 }, createdAt: "2026-01-01T00:00:00Z", deadline: new Date(Date.now() - deadlineAgo).toISOString() }));
  await db.raw("SADD", "task_ids", "t1");
  if (parked) await db.raw("HSET", "payouts:waiting", "pots:t1", JSON.stringify({ proofSubmissionId: "p1" }));
};
beforeEach(async () => {
  if (!HAS_REDIS) return;
  await db.raw("FLUSHALL"); unreadable = false;
  Object.assign(w, { sends: [], status: REFUNDED, notes: [] });
  vi.stubEnv("CRON_SECRET", "c");
  w.redis = {
    get: (k: string) => db.raw("GET", k), del: (k: string) => db.raw("DEL", k),
    set: (k: string, v: unknown, o: { nx?: boolean } = {}) => db.raw("SET", k, text(v), ...(o.nx ? ["NX"] : [])),
    sadd: (k: string, v: string) => db.raw("SADD", k, v), srem: (k: string, v: string) => db.raw("SREM", k, v), smembers: (k: string) => db.raw("SMEMBERS", k),
    hget: async (k: string, f: string) => { if (unreadable) throw new Error("unreadable"); return db.raw("HGET", k, f); },
    hdel: (k: string, f: string) => db.raw("HDEL", k, f), hexists: (k: string, f: string) => db.raw("HEXISTS", k, f),
    eval: (x: string, k: string[], a: Array<string | number>) => db.raw("EVAL", x, k.length, ...k, ...a),
    pipeline: () => { const q: Array<Promise<unknown>> = []; const p = { get: (k: string) => { q.push(db.raw("GET", k)); return p; }, exec: () => Promise.all(q) }; return p; },
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
});
const hourly = async () => {
  const { GET } = await import("@/app/api/cron/expire-tasks/route");
  return (await GET(new NextRequest("http://localhost/x", { headers: { authorization: "Bearer c" } }))).json();
};
const state = async () => ({
  sends: w.sends, refund: JSON.parse(String(await db.raw("GET", "task:t1"))).escrowV2RefundTx ?? null,
  waiting: await db.raw("HLEN", "payouts:waiting"), person: await db.raw("SMEMBERS", "settle:needs-person"),
  told: w.notes.map((n) => [n.userId === POSTER ? "poster" : "helper", n.title]),
});
const both = [["poster", "Your money is back"], ["helper", "Payment not sent"]];
const saved = { sends: [], refund: REFUND, waiting: 0, person: ["release:t1"], told: both };

describe.skipIf(!HAS_REDIS)("refunds during the payout pause", () => {
  it("saves a refund that is on chain, ends the wait and tells both people once", async () => {
    await waits(3 * DAY);
    await hourly(); await hourly();
    expect(await state()).toEqual(saved);
    expect(w.notes[0].body).toBe('$2 USDC went back to your wallet for "Water the plants". The helper was not paid.');
    expect(w.notes[1].body).toContain("this payment will not be sent");
  });
  it("sends no refund of its own while an approved payment waits, however old", async () => {
    w.status = FUNDED; await waits(40 * DAY);
    await hourly();
    expect(await state()).toEqual({ sends: [], refund: null, waiting: 1, person: [], told: [] });
  });
  it("still saves a refund when the waiting list cannot be read, and sends nothing", async () => {
    unreadable = true; await waits(40 * DAY);
    await hourly();
    expect(await state()).toEqual(saved);
    w.status = FUNDED; w.sends = []; await waits(40 * DAY);
    await hourly();
    expect(w.sends).toEqual([]);
  });
  it("control: a favour that nobody approved is still sent back after 14 days", async () => {
    w.status = FUNDED; await waits(40 * DAY, false);
    await hourly();
    expect(await state()).toEqual({ sends: ["refund"], refund: REFUND, waiting: 0, person: [], told: [both[0]] });
  });
  it("the first run after opening finds the refund, pays nobody and tells both", async () => {
    await waits(3 * DAY);
    const { payWaitingRelease } = await import("@/app/api/escrow-v2/v4");
    expect(await payWaitingRelease("t1", "p1")).toBe(false);
    expect(await state()).toEqual(saved);
  });
});
