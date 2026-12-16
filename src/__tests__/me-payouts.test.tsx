import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// GET /api/me/payouts shows a helper their own $2 campaign payout (favour8
// blocker: a queued payout was invisible to its helper). Session only, read
// only, and it never serializes the payout record (signed bytes, nonce, sender).
// Record shapes below are the ones the favour9 walk wrote on a real Redis.

const store = new Map<string, string>();
const writes: string[] = [];
const fake = {
  get: async (k: string) => store.get(k) ?? null,
  set: async (k: string) => { writes.push(`set ${k}`); return "OK"; },
  del: async (k: string) => { writes.push(`del ${k}`); return 1; },
  eval: async () => { writes.push("eval"); return null; },
  sadd: async () => { writes.push("sadd"); return 1; },
  srem: async () => { writes.push("srem"); return 1; },
};
let offline = false;
vi.mock("@/lib/redis", () => ({ getRedis: () => offline ? null : fake }));
// The running payout wallet. Only its address is read; nothing is signed.
const running: { sender: string | null } = { sender: null };
vi.mock("@/lib/escrow", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/escrow")>(),
  getPayoutClients: () => (running.sender ? { wallet: { account: { address: running.sender } } } : null),
}));

import { GET } from "@/app/api/me/payouts/route";
import { HistoryView } from "@/components/fv/HistoryScreen";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";

const C = "say-it-out-loud";
const BEN = "0x7e57da7a000000000000000000000000000000b2";
const ANA = "0x7e57da7a000000000000000000000000000000a1";
const SENDER = "0xe997dffd7cef8f779f1edbb8c2c21758c35b36e1";
const RAW = "0x02f8test0data0not0a0real0transaction";

const get = (url: string, cookieFor?: string) =>
  GET(new Request(url, {
    headers: cookieFor ? { cookie: `${SESSION_COOKIE}=${issueSessionToken(cookieFor, Date.now())}` } : {},
  }) as never);
const rec = (wallet: string, state: string, extra: Record<string, unknown> = {}) =>
  store.set(`unlock:${C}:payout:${wallet}`, JSON.stringify({
    payoutId: `${C}|${wallet}`, generation: 1, state, slot: true, attemptId: "a1", action: "payout",
    terms: { chainId: 480, token: "0x79a02482a880bce3f13e09da970dc34db4cd24d1", recipient: wallet, amountUnits: "2000000", sender: SENDER },
    ...extra,
  }));

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret";
  store.clear();
  writes.length = 0;
  running.sender = SENDER;
});

describe("a helper sees their own queued payout", () => {
  it("a queued payout (reserved, not signed) reads as waiting", async () => {
    rec(BEN, "reserved_unsigned");
    const body = await (await get("http://localhost/api/me/payouts", BEN)).json();
    expect(body.payouts).toEqual([{ campaignId: C, campaignName: expect.any(String), amountUsdc: 2, status: "waiting", payTx: null }]);
  });

  it("signed and unresolved sends read as pending, never as paid or unsent", async () => {
    for (const state of ["signed", "broadcast_unresolved"]) {
      rec(BEN, state, { signed: { nonce: 7, raw: RAW, hash: "0x" + "ab".repeat(32), sender: SENDER } });
      const body = await (await get("http://localhost/api/me/payouts", BEN)).json();
      expect(body.payouts[0].status).toBe("pending");
      const text = JSON.stringify(body);
      for (const secret of [RAW, SENDER, "nonce", "attemptId", "terms", "0x" + "ab".repeat(32)]) expect(text).not.toContain(secret);
    }
  });

  it("no signer (not_claimed), a final revert, or an old reserved row reads as on hold", async () => {
    rec(BEN, "not_claimed");
    expect((await (await get("http://localhost/api/me/payouts", BEN)).json()).payouts[0].status).toBe("on_hold");
    rec(BEN, "needs_reconciliation", { reason: "final_revert:x" });
    expect((await (await get("http://localhost/api/me/payouts", BEN)).json()).payouts[0].status).toBe("on_hold");
    store.clear();
    store.set(`unlock:${C}:state:${BEN}`, JSON.stringify({ reserved: true, payTx: null, paid: false }));
    expect((await (await get("http://localhost/api/me/payouts", BEN)).json()).payouts[0].status).toBe("on_hold");
  });

  it("a signer change or no signer holds a queued or signed payout", async () => {
    const OTHER = "0x63a5597f9b2e371bebdc447a3d2b88eeb1a89ef0";
    rec(BEN, "signed", { signed: { nonce: 0, raw: RAW, hash: "0x" + "ab".repeat(32), sender: OTHER } });
    expect((await (await get("http://localhost/api/me/payouts", BEN)).json()).payouts[0].status).toBe("on_hold");
    rec(BEN, "reserved_unsigned");
    running.sender = OTHER;
    expect((await (await get("http://localhost/api/me/payouts", BEN)).json()).payouts[0].status).toBe("on_hold");
    running.sender = null;
    expect((await (await get("http://localhost/api/me/payouts", BEN)).json()).payouts[0].status).toBe("on_hold");
  });

  it("an old paid row wins over the worker's leftover not_claimed record", async () => {
    rec(BEN, "not_claimed");
    store.set(`unlock:${C}:state:${BEN}`, JSON.stringify({ reserved: true, payTx: "0x" + "ef".repeat(32), paid: true }));
    const body = await (await get("http://localhost/api/me/payouts", BEN)).json();
    expect(body.payouts[0]).toMatchObject({ status: "paid", payTx: "0x" + "ef".repeat(32) });
  });

  it("a settled payout reads as paid with its transaction", async () => {
    rec(BEN, "settled", { settledHash: "0x" + "cd".repeat(32) });
    const body = await (await get("http://localhost/api/me/payouts", BEN)).json();
    expect(body.payouts[0]).toMatchObject({ status: "paid", payTx: "0x" + "cd".repeat(32) });
  });

  it("a mixed-case session address still finds the record", async () => {
    rec(BEN, "reserved_unsigned");
    const mixed = "0x7E57DA7A000000000000000000000000000000B2";
    const body = await (await get("http://localhost/api/me/payouts", mixed)).json();
    expect(body.payouts.map((p: { status: string }) => p.status)).toEqual(["waiting"]);
  });

  it("a helper with no payout gets an empty list", async () => {
    const body = await (await get("http://localhost/api/me/payouts", ANA)).json();
    expect(body).toEqual({ authenticated: true, payouts: [] });
  });
});

describe("nobody else sees it, and nothing is written", () => {
  it("a guest gets nothing", async () => {
    rec(BEN, "reserved_unsigned");
    const res = await get(`http://localhost/api/me/payouts?address=${BEN}`);
    expect(await res.json()).toEqual({ authenticated: false, payouts: [] });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("a stranger cannot read another wallet's payout by ?address=", async () => {
    rec(BEN, "reserved_unsigned");
    const body = await (await get(`http://localhost/api/me/payouts?address=${BEN}`, ANA)).json();
    expect(body.payouts).toEqual([]);
  });

  it("the store sees zero writes and zero scripts", async () => {
    rec(BEN, "reserved_unsigned");
    await get("http://localhost/api/me/payouts", BEN);
    await get("http://localhost/api/me/payouts");
    expect(writes).toEqual([]);
  });
});

describe("History shows each payout state in plain words", () => {
  const view = (status: "waiting" | "pending" | "on_hold" | "paid") => renderToStaticMarkup(
    <HistoryView mine={[]} stats={{}} signedIn={true} error={null} latest={[]}
      payouts={[{ campaignId: C, campaignName: "TEST DATA campaign", amountUsdc: 2, status, payTx: null }]} />,
  ).replaceAll("<!-- -->", "");

  it("waiting: queued, not sent", () => {
    const html = view("waiting");
    expect(html).toContain("$2 USDC waiting");
    expect(html).toContain("It has not been sent yet.");
  });
  it("on hold: nothing sent and nothing promised", () => {
    const html = view("on_hold");
    expect(html).toContain("$2 USDC on hold");
    expect(html).toContain("Not paid yet.");
    expect(html).not.toMatch(/on its way|will be paid|soon/i);
  });
  it("pending: started, not confirmed, and never called unsent", () => {
    const html = view("pending");
    expect(html).toContain("$2 USDC pending");
    expect(html).toContain("It is not confirmed yet.");
    expect(html).not.toContain("not been sent");
  });
  it("paid", () => {
    expect(view("paid")).toContain("$2 USDC paid");
  });
  it("a guest sees no payout block", () => {
    const html = renderToStaticMarkup(<HistoryView mine={null} stats={{}} signedIn={false} error={null} latest={[]}
      payouts={[{ campaignId: C, campaignName: "x", amountUsdc: 2, status: "waiting", payTx: null }]} />);
    expect(html).not.toContain("Your payouts");
  });
});

it("reports an unavailable ledger without returning a false empty history or error details", async () => {
  const mock = vi.spyOn(fake, "get").mockRejectedValueOnce(new Error("internal detail"));
  try {
    const response = await get("http://localhost/api/me/payouts", BEN);
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ error: "payouts_unavailable" });
    expect(writes).toEqual([]);
  } finally { mock.mockRestore(); }
});

it("returns unavailable when the record store is not configured", async () => {
  offline = true;
  try {
    expect((await get("http://localhost/api/me/payouts", BEN)).status).toBe(503);
    expect(await (await get("http://localhost/api/me/payouts")).json()).toEqual({authenticated:false, payouts:[]});
  } finally { offline = false; }
});
