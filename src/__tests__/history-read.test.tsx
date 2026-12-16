// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { HistoryScreen } from "@/components/fv/HistoryScreen";

vi.mock("next/link", () => ({ default: "a" }));
const el = document.createElement("div");
let root: ReturnType<typeof createRoot>;
let session = true;
let payouts: unknown;
let work: unknown;
const ok = (body: unknown) => ({ ok: true, json: async () => body });
async function openHistory() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/session") return ok({ authenticated: session });
    if (path === "/api/stats") return ok({});
    if (path === "/api/me/contributions") return work;
    if (path === "/api/me/payouts") return payouts;
    throw Error(path);
  }));
  root = createRoot(el);
  await act(async () => root.render(<HistoryScreen />));
}
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  session = true;
});
const saved = ok({ authenticated: true, contributions: [{ taskId:"sample", at:1, description:"Sample work", points:7 }] });
it("retries a failed payout read and preserves earned points", async () => {
  work = saved;
  payouts = { ok: false };
  await openHistory();
  expect(el.textContent).toContain("7 pts");
  expect(el.textContent).toContain("Could not load campaign payouts");
  expect(el.textContent).not.toContain("No campaign payouts");
  payouts = ok({authenticated:true,payouts:[{campaignId:"demo",campaignName:"Sample campaign",status:"pending",amountUsdc:2}]});
  await act(async () => el.querySelector("button")!.click());
  expect(el.textContent).toContain("USDC pending");
  expect(el.textContent).not.toContain("Could not load");
  expect(el.textContent).toContain("7 pts");
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => !options?.method || options.method === "GET")).toBe(true);
});
it("distinguishes a successful empty result from an unavailable points total", async () => {
  payouts = ok({authenticated:true,payouts:[]});
  work = {ok:false};
  await openHistory();
  expect(el.textContent).toContain("No campaign payouts");
  expect(el.textContent).not.toContain("0 pts");
  expect(el.textContent).not.toContain("Reading your work");
});
it("does not present a malformed response as a decision", async () => {
  work = saved;
  payouts = ok({authenticated:true,payouts:[{status:"unexpected"}]});
  await openHistory();
  expect(el.textContent).toContain("Could not load campaign payouts");
});
it("discards private details when the session expires mid-read", async () => {
  work = saved;
  payouts = ok({authenticated:false,payouts:[]});
  await openHistory();
  expect(el.textContent).not.toContain("Sample work");
  expect(el.textContent).toContain("Sign in");
});
it("never asks for payouts as a guest", async () => {
  session = false;
  await openHistory();
  expect(el.textContent).not.toContain("Your payouts");
  expect(vi.mocked(fetch).mock.calls.some(([p]) => p === "/api/me/payouts")).toBe(false);
});
