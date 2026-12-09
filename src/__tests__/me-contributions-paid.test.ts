import { describe, it, expect, beforeEach, vi } from "vitest";

// FAVOUR18 journey walk (9 Dec 2026): a helper paid $0.975 on chain saw the
// favour in History as "+0". A paid favour carries no points, so History must
// show the recorded payout, or that it is pending, from the task row.
const ME = "0xcccccccccccccccccccccccccccccccccccccccc";
const OTHER = "0x1111111111111111111111111111111111111111";
const rows: Record<string, Record<string, unknown>> = {};
vi.mock("@/lib/completions", () => ({
  listContributions: async () => [
    { taskId: "paid", points: 0 }, { taskId: "pending", points: 0 }, { taskId: "points", points: 5 },
    { taskId: "gone", points: 0 }, { taskId: "someone-else", points: 0 }, { taskId: "refunded", points: 0 },
  ],
}));
vi.mock("@/lib/store", () => ({ getTask: async (id: string) => rows[id] ?? null }));

import { GET } from "@/app/api/me/contributions/route";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret";
  rows.paid = { rewardType: "usdc-v2", claimant: ME, settlementTx: "0xp", escrowV2PaidUsdc: 0.975 };
  rows.pending = { rewardType: "usdc-v2", claimant: ME, settlementTx: null, escrowV2PaidUsdc: null };
  rows.points = { rewardType: "points", claimant: ME };
  // Cold review 9 Dec: the proof passed, the poster never paid and reclaimed. Not "pending".
  rows.refunded = { rewardType: "usdc-v2", claimant: ME, settlementTx: null, escrowV2PaidUsdc: null, escrowV2RefundTx: "0xr" };
  rows["someone-else"] = { rewardType: "usdc-v2", claimant: OTHER, settlementTx: "0xp", escrowV2PaidUsdc: 0.975 };
});

it("adds the recorded payout to the helper's own paid favours only", async () => {
  const res = await GET(new Request("http://localhost/api/me/contributions", { headers: { cookie: `${SESSION_COOKIE}=${issueSessionToken(ME, Date.now())}` } }) as never);
  const list = (await res.json()).contributions as Array<{ taskId: string; paidFavour?: boolean; paidUsdc?: number | null; paidState?: string }>;
  const by = Object.fromEntries(list.map((c) => [c.taskId, c]));
  expect(by.paid).toMatchObject({ paidFavour: true, paidUsdc: 0.975 });
  expect(by.pending).toMatchObject({ paidFavour: true, paidUsdc: null, paidState: "pending" });
  expect(by.paid.paidState).toBe("paid");
  expect(by.refunded).toMatchObject({ paidFavour: true, paidUsdc: null, paidState: "refunded" });
  expect(by.points.paidFavour).toBeUndefined();
  expect(by.gone.paidFavour).toBeUndefined();
  expect(by["someone-else"].paidUsdc ?? null).toBeNull();
});
