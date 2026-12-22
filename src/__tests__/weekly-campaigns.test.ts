import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

// A small in-memory store with only the commands this feature uses.
const store = vi.hoisted(() => ({
  kv: new Map<string, unknown>(), hashes: new Map<string, Map<string, string>>(), expiry: [] as [string, number][], down: false, missing: false, txFails: false,
}));
vi.mock("@/lib/redis", () => {
  const up = () => { if (store.down) throw new Error("store down"); };
  const client = {
    get: async (k: string) => { up(); return store.kv.get(k) ?? null; },
    set: async (k: string, v: unknown) => { up(); store.kv.set(k, v); return "OK"; },
    del: async (k: string) => { up(); return store.kv.delete(k) ? 1 : 0; },
    // One transaction: every command applies, or none does. The plain expire and
    // pexpire are missing on purpose, so a two-step save cannot pass here.
    multi: () => {
      const steps: (() => unknown)[] = [];
      const tx = {
        set: (k: string, v: number, o: { nx: true; px: number }) => { steps.push(() => { if (store.kv.has(k)) return null; store.kv.set(k, v); store.expiry.push([k, o.px]); return "OK"; }); return tx; },
        incr: (k: string) => { steps.push(() => { const n = Number(store.kv.get(k) ?? 0) + 1; store.kv.set(k, n); return n; }); return tx; },
        hsetnx: (k: string, f: string, v: string) => { steps.push(() => {
          if (!store.hashes.has(k)) store.hashes.set(k, new Map());
          const h = store.hashes.get(k)!;
          if (h.has(f)) return 0;
          h.set(f, v);
          return 1;
        }); return tx; },
        expire: (k: string, s: number) => { steps.push(() => { store.expiry.push([k, s]); return 1; }); return tx; },
        exec: async () => { up(); if (store.txFails) throw new Error("the second step failed"); return steps.map((s) => s()); },
      };
      return tx;
    },
    hget: async (k: string, f: string) => { up(); return store.hashes.get(k)?.get(f) ?? null; },
    hgetall: async (k: string) => { up(); const h = store.hashes.get(k); return h?.size ? Object.fromEntries(h) : null; },
  };
  return { getRedis: () => (store.missing ? null : client) };
});

import { GET, POST } from "@/app/api/weekly/route";
import { GET as ADMIN_GET, POST as ADMIN_POST } from "@/app/api/admin/weekly/route";
import { WEEKLY_CAMPAIGNS, addDays, parisDay, setApproval, weeklyDigest } from "@/lib/weekly-campaigns";

const [first, second] = WEEKLY_CAMPAIGNS;
const device = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const at = (iso: string) => vi.setSystemTime(new Date(iso));
const WEEK1 = "2026-12-30T12:00:00Z";
const WEEK2 = "2027-01-06T12:00:00Z";
const approve = async (c = first) => expect(await setApproval(c.id, weeklyDigest(c))).toBe("ok");
const view = async () => (await GET()).json();
const tap = (body: unknown) => POST(new Request("http://localhost/api/weekly", { method: "POST", body: JSON.stringify(body) }) as any);
const answer = (n: number, a = "right", id = first.id) => tap({ id, answer: a, cid: device(n) });

beforeEach(() => {
  store.kv.clear(); store.hashes.clear(); store.expiry = []; store.down = false; store.missing = false; store.txFails = false;
  vi.useFakeTimers({ toFake: ["Date"] });
  at(WEEK1);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("the four campaigns", () => {
  it("are four Mondays in a row, each with an https link and 3 or 4 answers", () => {
    expect(WEEKLY_CAMPAIGNS.map((c) => c.monday)).toEqual(["2026-12-28", "2027-01-04", "2027-01-11", "2027-01-18"]);
    for (const c of WEEKLY_CAMPAIGNS) {
      expect(new Date(`${c.monday}T00:00:00Z`).getUTCDay()).toBe(1);
      expect(c.link).toMatch(/^https:\/\//);
      expect([3, 4]).toContain(c.answers.length);
      expect(new Set(c.answers.map((a) => a.id)).size).toBe(c.answers.length);
    }
  });
  it("name the exact picture file, and a campaign without one is allowed", () => {
    expect(first.picture).toBeDefined();
    for (const { picture } of WEEKLY_CAMPAIGNS) if (picture) {
      const file = readFileSync(join("public", picture.src));
      expect(createHash("sha256").update(file).digest("hex").slice(0, 16)).toBe(picture.sha256);
      expect(picture.alt.length).toBeGreaterThan(10);
    }
    expect(WEEKLY_CAMPAIGNS.some((c) => !c.picture)).toBe(true);
  });
  it("never reach the browser bundle: only API routes import the list", () => {
    const files = (readdirSync("src", { recursive: true }) as string[]).filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes("__tests__"));
    const users = files.filter((f) => /^import (?!type ).*weekly-campaigns"/m.test(readFileSync(join("src", f), "utf8")));
    expect(users.sort()).toEqual(["app/api/admin/weekly/route.ts", "app/api/weekly/route.ts"]);
  });
});

describe("approval", () => {
  it("hides every campaign and refuses its answers until it is approved", async () => {
    expect(await view()).toEqual({ current: null, last: null });
    expect((await answer(1)).status).toBe(404);
    expect(store.hashes.size).toBe(0);
  });
  it("opens only the approved campaign", async () => {
    await approve(first);
    expect((await view()).current.id).toBe(first.id);
    at(WEEK2);
    expect((await view()).current).toBeNull();
    expect((await answer(1, "used", second.id)).status).toBe(404);
  });
  it("hides a campaign whose text changed after approval", async () => {
    await approve();
    const kept = first.question;
    try {
      first.question = "Another question?";
      expect((await view()).current).toBeNull();
      expect((await answer(1)).status).toBe(404);
    } finally { first.question = kept; }
    expect((await view()).current.id).toBe(first.id);
  });
  it("hides a campaign whose picture changed after approval", async () => {
    await approve();
    const kept = first.picture;
    try {
      for (const other of [undefined, { ...kept!, sha256: "0000000000000000" }, { ...kept!, src: "/hero/desk.jpg" }]) {
        first.picture = other;
        expect((await view()).current).toBeNull();
      }
    } finally { first.picture = kept; }
    expect((await view()).current.picture).toEqual({ src: kept!.src, alt: kept!.alt });
  });
  it("hides the card, its answers and its result again after a revoke", async () => {
    await approve();
    expect((await answer(1)).status).toBe(200);
    expect(await setApproval(first.id, null)).toBe("ok");
    expect((await view()).current).toBeNull();
    expect((await answer(2)).status).toBe(404);
    at(WEEK2);
    expect((await view()).last).toBeNull();
  });
  it("stays hidden when the approval cannot be read", async () => {
    await approve();
    store.down = true;
    expect(await view()).toEqual({ current: null, last: null });
    store.down = false; store.missing = true;
    expect(await view()).toEqual({ current: null, last: null });
  });
  it("never sends a visitor what the result is for", async () => {
    await approve();
    expect(JSON.stringify(await view())).not.toContain(first.use);
  });
  it("needs the admin secret and the digest that was reviewed", async () => {
    const call = (body: unknown, secret?: string) => ADMIN_POST(new Request("http://localhost/api/admin/weekly", { method: "POST", headers: secret ? { authorization: `Bearer ${secret}` } : {}, body: JSON.stringify(body) }) as any);
    const good = { id: first.id, digest: weeklyDigest(first) };
    vi.stubEnv("ADMIN_SECRET", "");
    expect((await call(good)).status).toBe(401);
    vi.stubEnv("ADMIN_SECRET", "test-secret");
    expect((await call(good, "wrong")).status).toBe(401);
    expect((await ADMIN_GET(new Request("http://localhost/api/admin/weekly") as any)).status).toBe(401);
    expect((await call({ id: first.id }, "test-secret")).status).toBe(400);
    expect((await call({ ...good, digest: "v1:old" }, "test-secret")).status).toBe(409);
    expect((await view()).current).toBeNull();
    expect((await call(good, "test-secret")).status).toBe(200);
    expect((await view()).current.id).toBe(first.id);
    expect((await call({ id: first.id, revoke: true }, "test-secret")).status).toBe(200);
    expect((await view()).current).toBeNull();
  });
});

it("keeps every result readable for the admin after the public week, with no device id", async () => {
  await approve();
  await answer(1, "wrong");
  at("2027-02-01T12:00:00Z");
  expect(await view()).toEqual({ current: null, last: null });
  vi.stubEnv("ADMIN_SECRET", "test-secret");
  const res = await ADMIN_GET(new Request("http://localhost/api/admin/weekly", { headers: { authorization: "Bearer test-secret" } }) as any);
  const body = await res.json();
  expect(body.campaigns[0].result).toMatchObject({ state: "counted", total: 1 });
  expect(body.campaigns[1].result).toEqual({ state: "empty" });
  expect(JSON.stringify(body)).not.toContain("00000000-");
});

describe("Monday in Paris", () => {
  it("opens at 00:00 Paris and not one second before", async () => {
    await approve();
    at("2026-12-27T22:59:59Z");
    expect((await view()).current).toBeNull();
    expect((await answer(1)).status).toBe(404);
    at("2026-12-27T23:00:00Z");
    expect((await view()).current.id).toBe(first.id);
    expect((await answer(1)).status).toBe(200);
  });
  it("closes at the next Monday 00:00 Paris", async () => {
    await approve();
    at("2027-01-03T22:59:59Z");
    expect((await answer(1)).status).toBe(200);
    at("2027-01-03T23:00:00Z");
    expect((await answer(2)).status).toBe(404);
    expect((await view()).current).toBeNull();
  });
  it("follows summer time too", () => {
    expect(parisDay(Date.parse("2027-07-04T21:59:59Z"))).toBe("2027-07-04");
    expect(parisDay(Date.parse("2027-07-04T22:00:00Z"))).toBe("2027-07-05");
    expect(addDays("2027-03-22", 7)).toBe("2027-03-29");
  });
});

describe("answers", () => {
  it("counts one device once, whatever it taps next", async () => {
    await approve();
    expect(await (await answer(1, "right")).json()).toEqual({ counted: true, answer: "right" });
    expect(await (await answer(1, "wrong")).json()).toEqual({ counted: false, answer: "right" });
    expect(await (await tap({ id: first.id, answer: "open", cid: "00000000-0000-4000-8000-000000000001".toUpperCase() })).json()).toEqual({ counted: false, answer: "right" });
    at(WEEK2);
    expect((await view()).last.result.total).toBe(1);
  });
  it("stores what the privacy page says: the id and the answer, 90 days, and the address count for one hour", async () => {
    await approve();
    await answer(1, "right");
    expect([...store.hashes].map(([k, h]) => [k, ...h])).toEqual([[`weekly:answers:${first.id}`, [device(1), "right"]]]);
    expect(store.expiry).toEqual([["rl:weekly:unknown", 3_600_000], [`weekly:answers:${first.id}`, 90 * 86400]]);
    store.expiry = [];
    await answer(1, "wrong");
    expect(store.expiry).toEqual([]); // neither the 90 days nor the hour starts again
    expect(store.kv.get("rl:weekly:unknown")).toBe(2);
    const page = readFileSync("src/app/privacy/page.tsx", "utf8").replace(/\s+/g, " ");
    expect(page).toContain("We delete the answers 90 days after the last new answer to that campaign.");
    expect(page).toContain("under your network address for one hour.");
  });
  it("saves nothing at all when the time limit cannot be saved, and says so", async () => {
    await approve();
    store.txFails = true;
    const res = await answer(1, "right");
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("Your answer was not saved. Try again.");
    expect(store.hashes.size).toBe(0);
    expect([...store.kv.keys()].filter((k) => k.startsWith("rl:"))).toEqual([]);
    expect(store.expiry).toEqual([]);
    store.txFails = false;
    expect(await (await answer(1, "right")).json()).toEqual({ counted: true, answer: "right" });
  });
  it("counts one of two taps that arrive together", async () => {
    await approve();
    const got = await Promise.all([answer(1, "right"), answer(1, "wrong")]);
    const bodies = await Promise.all(got.map((r) => r.json()));
    expect(bodies.filter((b) => b.counted)).toHaveLength(1);
  });
  it("refuses an unknown answer, a missing device and a broken body", async () => {
    await approve();
    expect((await answer(1, "made-up")).status).toBe(400);
    expect((await tap({ id: first.id, answer: "right" })).status).toBe(400);
    expect((await tap({ id: first.id, answer: "right", cid: "x" })).status).toBe(400);
    expect((await tap(null)).status).toBe(404);
    expect(store.hashes.size).toBe(0);
  });
  it("does not show this week's running count", async () => {
    await approve();
    const res = await answer(1);
    expect(Object.keys(await res.json()).sort()).toEqual(["answer", "counted"]);
    expect(await view()).toMatchObject({ last: null });
    expect(JSON.stringify(await view())).not.toMatch(/"(count|total)":/);
  });
});

describe("what everyone said last week", () => {
  it("shows the real counts, the most chosen first, and no device id", async () => {
    await approve();
    await answer(1, "right"); await answer(2, "wrong"); await answer(3, "wrong");
    at(WEEK2);
    const v = await view();
    expect(v.last.result).toEqual({ state: "counted", total: 3, answers: [
      { label: "Predictions that were wrong", count: 2 }, { label: "Predictions that came true", count: 1 },
      { label: "Predictions still open", count: 0 }, { label: "It did not work for me", count: 0 },
    ] });
    expect(JSON.stringify(v)).not.toContain("00000000-");
  });
  it("carries no number at all when nobody answered", async () => {
    await approve();
    at(WEEK2);
    expect((await view()).last.result).toEqual({ state: "empty" });
  });
  it("says unavailable, not zero, when the answers cannot be read", async () => {
    await approve();
    const { readResult } = await import("@/lib/weekly-campaigns");
    store.down = true;
    expect(await readResult(first)).toEqual({ state: "unavailable" });
    store.missing = true;
    expect(await readResult(first)).toEqual({ state: "unavailable" });
  });
});
