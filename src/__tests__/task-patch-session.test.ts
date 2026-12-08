import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

// FAVOUR11 cold review, finding 8 (8 Dec 2026): PATCH /api/tasks/[id] trusted a
// `poster` string in the body. Signed out, a caller who knew the poster's wallet
// (verify-proof leaked it, finding 7) changed the favour's agent: 200, stored.
// The poster must now hold the poster's session. The admin path is unchanged.

const POSTER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const kv = new Map<string, string>();
const stored = { task: null as null | Record<string, unknown> };
vi.mock("@/lib/store", () => ({
  getTask: async () => (stored.task ? structuredClone(stored.task) : null),
  setOnChainId: async () => {},
  setTaskAgent: async (_id: string, agent: unknown) => { const t = { ...stored.task, agent }; kv.set("task:t1", JSON.stringify(t)); return t; },
}));
vi.mock("@/lib/redis", () => ({
  getRedis: () => ({ set: async (k: string, v: string) => { kv.set(k, v); return "OK"; } }),
}));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));
vi.mock("@/lib/escrow", () => ({ isEscrowTaskFunded: async () => false }));

import { PATCH } from "@/app/api/tasks/[id]/route";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";

function patch(body: Record<string, unknown>, cookieWallet?: string, auth?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cookieWallet) headers.cookie = `${SESSION_COOKIE}=${issueSessionToken(cookieWallet, Date.now())}`;
  if (auth) headers.authorization = auth;
  const req = new NextRequest("http://localhost/api/tasks/t1", { method: "PATCH", headers, body: JSON.stringify(body) });
  return PATCH(req, { params: Promise.resolve({ id: "t1" }) });
}
const storedAgent = () => (kv.has("task:t1") ? JSON.parse(kv.get("task:t1")!).agent?.id ?? null : null);

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret";
  delete process.env.ADMIN_SECRET;
  kv.clear();
  stored.task = {
    id: "t1", poster: POSTER, claimant: null, status: "open", agent: null,
    description: "check the shelf", location: "Paris", bountyUsdc: 1, rewardType: "points",
    maxCompletions: 1, completionCount: 0, deadline: new Date(Date.now() + 86400000).toISOString(),
    createdAt: new Date().toISOString(),
  };
});

describe("PATCH /api/tasks/[id] needs the poster's session, not the poster's address", () => {
  it("signed out with the poster's wallet in the body: 403, agent unchanged", async () => {
    const res = await patch({ poster: POSTER, agentId: "shelfwatch" });
    expect(res.status).toBe(403);
    expect(storedAgent()).toBeNull();
  });

  it("signed in as another wallet, poster's wallet in the body: 403, agent unchanged", async () => {
    const res = await patch({ poster: POSTER, agentId: "shelfwatch" }, OTHER);
    expect(res.status).toBe(403);
    expect(storedAgent()).toBeNull();
  });

  it("the poster's own session: 200, agent set", async () => {
    const res = await patch({ poster: POSTER, agentId: "shelfwatch" }, POSTER);
    expect(res.status).toBe(200);
    expect(storedAgent()).toBe("shelfwatch");
  });

  it("the admin secret still works with no session", async () => {
    process.env.ADMIN_SECRET = "admin-test";
    const res = await patch({ agentId: "shelfwatch" }, undefined, "Bearer admin-test");
    expect(res.status).toBe(200);
    expect(storedAgent()).toBe("shelfwatch");
  });
});
