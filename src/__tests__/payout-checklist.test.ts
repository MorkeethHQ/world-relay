// The read-only checklist, with a fake live app and a fake store. No network.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { check, FIRST, ONLY_OSCAR, type Look, type Reader } from "../../scripts/payout-checklist";

const SECRET = "sentinel-store-token", OLD = "https://world-relay-old123.vercel.app", ID = "favour-0001";
let app: Record<string, { status?: number; body?: unknown; location?: string }>, store: Record<string, unknown>, calls: Array<[string, string]>, said: string[];
const look: Look = async (url, init) => {
  calls.push([init.method, url]);
  const a = app[url.replace("https://world-relay.vercel.app", "")];
  if (!a) throw new Error(`no answer, ${SECRET}`);
  return { status: a.status ?? 200, headers: new Headers(a.location ? { location: a.location } : {}), json: async () => a.body };
};
const db: Reader = {
  get: async (k) => { if (store[k] instanceof Error) throw store[k]; return store[k] ?? null; },
  hgetall: async (k) => (store[k] ?? null) as Record<string, unknown> | null,
  smembers: async (k) => (store[k] ?? []) as unknown[],
  scan: async () => [0, Object.keys(store)],
};
const go = (args = ["abcdef1", OLD], reader: Reader | null = db) => check(args, reader, look, (s) => said.push(s));
const line = (name: string) => said.find((s) => s.slice(5).startsWith(name));

beforeEach(() => {
  calls = []; said = [];
  vi.stubEnv("KV_REST_API_TOKEN", SECRET); vi.stubEnv("XMTP_WALLET_KEY", SECRET);
  app = {
    "/api/health": { body: { revision: "abcdef1234567" } },
    "/api/tasks/payout-checklist/escalate": { body: { umaEnabled: false, dispute: null } },
    "/api/escrow-stats": { body: { taskCount: 37, openLocked: "0" } },
    [`/api/tasks/${ID}`]: { body: {} },
    [OLD]: { status: 302, location: "https://vercel.com/sso-api?x=1" },
  };
  store = { task_ids: [ID], [`task:${ID}`]: JSON.stringify({ id: ID, description: "Water the plants", claimant: "0x" + "34".repeat(20), bountyUsdc: 3, onChainId: 8, pendingRelease: true }), "payouts:server": '{"open":false}', "payouts:waiting": { "escrow:8": "{}" } };
});

it("passes when everything is right, and still lists what only Oscar can do", async () => {
  expect(await go()).toBe(0);
  expect(said.filter((s) => s.startsWith("STOP"))).toEqual([]);
  expect(line("Waiting payments")).toContain("up to 1 go out after opening");
  expect(line("Waiting payments")).toContain("Water the plants");
  expect(said[0]).toBe(FIRST);
  for (const step of ONLY_OSCAR) expect(said.join("\n")).toContain(step);
});
it("stops on each thing that is wrong, missing or unreadable", async () => {
  const cases: Array<[string, () => void]> = [
    ["Live build", () => { app["/api/health"].body = { revision: "501160a0000" }; }],
    ["Live build", () => { app["/api/health"].body = {}; }],
    ["Dispute bonds", () => { app["/api/tasks/payout-checklist/escalate"].body = { umaEnabled: true }; }],
    ["Dispute bonds", () => { app["/api/tasks/payout-checklist/escalate"].body = {}; }],
    ["Old escrow", () => { app["/api/escrow-stats"].body = { taskCount: 37, openLocked: "2" }; }],
    ["Old escrow", () => { app["/api/escrow-stats"].body = { error: "x" }; }],
    ["Old build 1", () => { app[OLD] = { status: 200, body: {} }; }],
    ["Old build 1", () => { app[OLD] = { status: 302, location: "/home" }; }],
    ["Same store", () => { app[`/api/tasks/${ID}`].status = 404; }],
    ["Payments to helpers", () => { store["payouts:server"] = { open: true }; }],
    ["Payments to helpers", () => { delete store["payouts:server"]; }],
    ["Payments to helpers", () => { store["payouts:server"] = new Error(SECRET); }],
    ["Payments to helpers", () => { store["payouts:server"] = '{"open":false,"only":"escrow:8"}'; }],
    ["List for a person", () => { store["payouts:waiting"] = { "escrow:9": "{}" }; }],
    ["Campaign comeback-2026", () => { store["unlock:comeback-2026:writer"] = '{"open":true,"build":"dpl_x"}'; }],
    ["List for a person", () => { store["settle:needs-person"] = ["7"]; }],
    ["Dispute bonds", () => { delete app["/api/tasks/payout-checklist/escalate"]; }],
  ];
  const [a, s] = [JSON.stringify(app), JSON.stringify(store)];
  for (const [i, [name, breakIt]] of cases.entries()) {
    app = JSON.parse(a); store = JSON.parse(s); said = [];
    breakIt();
    expect([i, await go(), said.filter((x) => x.startsWith("STOP")).length, line(name)?.slice(0, 4)]).toEqual([i, 1, 1, "STOP"]);
    expect(said.join("\n")).not.toContain(SECRET);
  }
});
it("counts a check it could not do as not passed", async () => {
  expect(await go(["abcdef1"])).toBe(1);
  expect(await go(["abcdef1", OLD], null)).toBe(1);
  expect(await go(["abcdef1", "https://world-relay.vercel.app"])).toBe(1);
  expect(await go([])).toBe(1);
});
it("only reads: plain page reads, four store reads, no wallet key", async () => {
  await go();
  expect(calls.length).toBeGreaterThan(4);
  expect(new Set(calls.map(([m]) => m))).toEqual(new Set(["GET"]));
  const code = readFileSync(resolve(__dirname, "../../scripts/payout-checklist.ts"), "utf8");
  expect(code).not.toMatch(/WALLET_KEY|\.set\(|\.del\(|\.eval\(|\.hset|\.sadd|\.srem|"POST"|sendRaw|writeContract/);
});
