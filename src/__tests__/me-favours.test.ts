import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Task } from "@/lib/types";

// FAVOUR18 journey walk (9 Dec 2026). After posting a paid favour the funder had
// no way back to it: Profile and History listed nothing they posted, so they
// could not fund it when a helper accepted, pay after the proof, or reclaim it.
// GET /api/me/favours lists the session owner's own posted favours with the one
// next action. Session only, own rows only, no proof content.

const ME = "0xcccccccccccccccccccccccccccccccccccccccc";
const HELPER = "0x2222222222222222222222222222222222222222";
const THEM = "0x1111111111111111111111111111111111111111";
const row = (o: Partial<Task>): Task => ({
  id: "t", poster: ME, claimant: null, description: "Ask", category: "feedback", location: "Online", bountyUsdc: 1,
  rewardType: "usdc-v2", status: "open", deadline: new Date(Date.now() + 86_400_000).toISOString(), createdAt: new Date().toISOString(),
  escrowTxHash: null, settlementTx: null, escrowV2RefundTx: null, pendingRelease: false, onChainId: null, verificationResult: null,
  proofNote: "private proof note", proofImageUrl: "https://blob/private.jpg", ...o,
} as Task);
let tasks: Task[] = [];
vi.mock("@/lib/store", () => ({ listTasks: async () => tasks }));

import { GET } from "@/app/api/me/favours/route";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";
const get = (who?: string) => GET(new Request("http://localhost/api/me/favours", {
  headers: who ? { cookie: `${SESSION_COOKIE}=${issueSessionToken(who, Date.now())}` } : {},
}) as never);

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret";
  tasks = [
    row({ id: "open", createdAt: "2026-12-09T08:00:00.000Z" }),
    row({ id: "fund", status: "claimed", claimant: HELPER, createdAt: "2026-12-09T09:00:00.000Z" }),
    row({ id: "pay", status: "completed", claimant: HELPER, escrowTxHash: "0xf", pendingRelease: true, createdAt: "2026-12-09T10:00:00.000Z" }),
    row({ id: "paid", status: "completed", claimant: HELPER, escrowTxHash: "0xf", settlementTx: "0xp", createdAt: "2026-12-09T11:00:00.000Z" }),
    row({ id: "held", status: "expired", claimant: HELPER, escrowTxHash: "0xf", createdAt: "2026-12-09T12:00:00.000Z" }),
    row({ id: "refunded", status: "expired", claimant: HELPER, escrowTxHash: "0xf", escrowV2RefundTx: "0xr", createdAt: "2026-12-09T13:00:00.000Z" }),
    row({ id: "points", rewardType: "points", status: "completed", createdAt: "2026-12-09T07:00:00.000Z" }),
    row({ id: "theirs", poster: THEM }),
  ];
});

describe("GET /api/me/favours", () => {
  it("answers nothing without a session", async () => {
    const res = await get();
    expect(await res.json()).toEqual({ authenticated: false, favours: [] });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("lists only the session owner's posted favours, newest first, each with its next step", async () => {
    const res = await get(ME);
    const body = await res.json();
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(body.favours.map((f: { id: string; next: string }) => `${f.id}:${f.next}`)).toEqual([
      "refunded:refunded", "held:reclaim", "paid:paid", "pay:pay", "fund:fund", "open:waiting", "points:done",
    ]);
  });

  it("carries no proof, wallet or chain detail", async () => {
    const body = await (await get(ME)).json();
    const text = JSON.stringify(body);
    expect(text).not.toContain("private proof note");
    expect(text).not.toContain("blob/private");
    expect(text).not.toContain(HELPER);
    expect(text).not.toContain("0xf");
  });
});

// Cold review 9 Dec: an old favour with held money dropped off a 30-row list,
// and with it the only way back to Reclaim.
import { myPostedFavours as listMine } from "@/lib/my-favours";
describe("the funder's list keeps favours that need them", () => {
  it("keeps an old held favour past the limit", () => {
    const me = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const base = { poster: me, rewardType: "points", bountyUsdc: 0, status: "open", description: "x" };
    const tasks = Array.from({ length: 5 }, (_, i) => ({ ...base, id: `new${i}`, createdAt: new Date(2026, 11, 9, i).toISOString() }));
    tasks.push({ ...base, id: "old-held", rewardType: "usdc-v2", bountyUsdc: 1, status: "expired", escrowTxHash: "0xf", createdAt: new Date(2026, 0, 1).toISOString() } as never);
    const out = listMine(tasks as never, me, 3);
    expect(out.map((r) => r.id)).toContain("old-held");
    expect(out.find((r) => r.id === "old-held")?.next).toBe("reclaim");
    expect(out).toHaveLength(3);
  });
});
