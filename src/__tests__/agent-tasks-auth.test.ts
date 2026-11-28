import { beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// GET /api/agent/tasks: WHO MAY READ (FAVOURSEC28, 28 Nov 2026).
//
// The list used to answer any request whose Origin or Referer host matched the
// Host header. A script outside a browser sets all three, so a caller with no
// key and no session got the signed-in tier of the board. The rule now: an API
// key (checkAgentAuth) or a signed session cookie (lib/session.ts). The real
// auth and session modules run here; only the store and Redis are doubles.

const KEY = "rlk_test_key_favoursec28";
const ROWS = [
  {
    id: "open-1", poster: "agent:openclaw", claimant: null, status: "open", description: "Photo of the bakery queue",
    location: "Paris 11e", lat: 48.85837, lng: 2.29448, bountyUsdc: 5, deadline: "2099-01-01T00:00:00Z",
    createdAt: "2026-10-01T00:00:00Z", proofImageUrl: null, attestationTxHash: null, verificationResult: null,
  },
];

vi.mock("@/lib/redis", () => ({ getRedis: () => null }));
vi.mock("@/lib/store", () => ({
  listTasks: async () => ROWS.map((r) => ({ ...r })),
  getTask: async () => null,
  createTask: async () => null,
}));

beforeAll(() => {
  process.env.AGENT_API_KEY = KEY;
  process.env.SESSION_SECRET = "favoursec28-test-secret";
});

const URL_ = "http://localhost:3000/api/agent/tasks?status=all";
const FORGED = { host: "localhost:3000", origin: "http://localhost:3000", referer: "http://localhost:3000/" };

async function GET(headers: Record<string, string>) {
  const { GET } = await import("@/app/api/agent/tasks/route");
  return GET(new NextRequest(URL_, { headers }));
}

describe("GET /api/agent/tasks auth", () => {
  it("refuses forged Origin and Referer with no key and no session", async () => {
    const res = await GET(FORGED);
    expect(res.status).toBe(401);
  });

  it("refuses a forged Referer alone", async () => {
    const res = await GET({ host: FORGED.host, referer: FORGED.referer });
    expect(res.status).toBe(401);
  });

  it("refuses a tampered session cookie even with matching Origin", async () => {
    const { SESSION_COOKIE } = await import("@/lib/session");
    const res = await GET({ ...FORGED, cookie: `${SESSION_COOKIE}=not-a-token` });
    expect(res.status).toBe(401);
  });

  it("answers a real app call: a signed session cookie", async () => {
    const { SESSION_COOKIE, issueSessionToken } = await import("@/lib/session");
    const token = issueSessionToken("0x7e57da7a000000000000000000000000000000a1", Date.now());
    expect(token).toBeTruthy();
    const res = await GET({ ...FORGED, cookie: `${SESSION_COOKIE}=${token}` });
    expect(res.status).toBe(200);
    expect((await res.json()).tasks.map((t: { id: string }) => t.id)).toEqual(["open-1"]);
  });

  it("answers a keyed API call with no browser headers", async () => {
    const res = await GET({ authorization: `Bearer ${KEY}` });
    expect(res.status).toBe(200);
  });

  it("refuses a wrong key", async () => {
    const res = await GET({ authorization: "Bearer rlk_wrong" });
    expect(res.status).toBe(401);
  });
});

describe("POST /api/agent/tasks auth (already key-only, held here)", () => {
  it("refuses forged Origin and Referer with no key", async () => {
    const { POST } = await import("@/app/api/agent/tasks/route");
    const res = await POST(new NextRequest("http://localhost:3000/api/agent/tasks", {
      method: "POST",
      headers: { ...FORGED, "content-type": "application/json" },
      body: JSON.stringify({ description: "forged", location: "Paris", bounty_usdc: 1 }),
    }));
    expect(res.status).toBe(401);
  });
});
