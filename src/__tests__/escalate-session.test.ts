// The dispute route makes the server pay a bond. Only the signed-in person on
// this favour may start it; an address in the body counts for nothing.
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const HELPER = "0x" + "a1".repeat(20), POSTER = "0x" + "b2".repeat(20), STRANGER = "0x" + "c3".repeat(20);
const uma = vi.hoisted(() => ({
  isUmaEnabled: () => true,
  getUmaDisputeState: async () => null,
  assertTaskCompletion: vi.fn(async () => ({ assertionId: "a", txHash: "t" })),
  disputeTaskAssertion: vi.fn(async () => ({ txHash: "t" })),
  settleTaskAssertion: vi.fn(async () => ({ txHash: "t", resolution: true })),
}));
vi.mock("@/lib/uma-oracle", () => uma);
vi.mock("@/lib/store", () => ({ getTask: async () => ({ id: "t1", description: "x", claimant: HELPER, poster: POSTER, verificationResult: { verdict: "flag" } }) }));
vi.mock("@/lib/sse", () => ({ broadcastEvent: async () => {} }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ ok: true }), getClientIp: () => "127.0.0.1" }));

const pause = vi.hoisted(() => ({ open: true }));
vi.mock("@/lib/server-payouts", () => ({ serverPayoutsOpen: async () => pause.open }));

import { POST } from "@/app/api/tasks/[id]/escalate/route";
import { SESSION_COOKIE, issueSessionToken } from "@/lib/session";

const call = (action: string, address: string, as: string | null) => POST(new NextRequest("https://example.test/x", {
  method: "POST", body: JSON.stringify({ action, address }),
  headers: as ? { cookie: `${SESSION_COOKIE}=${issueSessionToken(as, Date.now())}` } : {},
}), { params: Promise.resolve({ id: "t1" }) }).then((r) => r.status);
const sent = () => uma.assertTaskCompletion.mock.calls.length + uma.disputeTaskAssertion.mock.calls.length + uma.settleTaskAssertion.mock.calls.length;

beforeEach(() => { vi.stubEnv("SESSION_SECRET", "test-secret"); vi.clearAllMocks(); });

it("refuses every action without a session, even with the right address in the body", async () => {
  expect(await call("assert", HELPER, null)).toBe(401);
  expect(await call("dispute", POSTER, null)).toBe(401);
  expect(await call("settle", HELPER, null)).toBe(401);
  expect(sent()).toBe(0);
});
it("refuses a signed-in person who is not the one allowed", async () => {
  expect(await call("assert", HELPER, STRANGER)).toBe(403);
  expect(await call("assert", HELPER, POSTER)).toBe(403);
  expect(await call("dispute", POSTER, HELPER)).toBe(403);
  expect(await call("settle", HELPER, STRANGER)).toBe(403);
  expect(sent()).toBe(0);
});
it("lets the signed-in helper assert and the signed-in poster dispute, using the session wallet", async () => {
  expect(await call("assert", STRANGER, HELPER)).toBe(200);
  expect(uma.assertTaskCompletion).toHaveBeenCalledWith("t1", "x", HELPER);
  expect(await call("dispute", STRANGER, POSTER)).toBe(200);
  expect(uma.disputeTaskAssertion).toHaveBeenCalledWith("t1", POSTER);
  expect(await call("settle", STRANGER, POSTER)).toBe(200);
});
it("spends nothing while payouts are paused and answers in plain words", async () => {
  pause.open = false;
  try {
    expect(await call("assert", HELPER, HELPER)).toBe(200);
    expect(await call("dispute", POSTER, POSTER)).toBe(200);
    expect(await call("settle", HELPER, HELPER)).toBe(200);
    expect(await call("settle", POSTER, POSTER)).toBe(200);
    expect(sent()).toBe(0);
  } finally { pause.open = true; }
});
