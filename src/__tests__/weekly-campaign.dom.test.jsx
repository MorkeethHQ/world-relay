// @vitest-environment jsdom
import { beforeEach, afterEach, test, expect, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { WeeklyCampaign } from "@/components/WeeklyCampaign";

const current = { id: "w1", project: "SYNTHETIC", title: "Try it", action: "Open it.", link: "https://example.invalid/", question: "Which one?", answers: [{ id: "a", label: "First" }, { id: "b", label: "Second" }, { id: "c", label: "Third" }] };
let host, root, view, posts, reply;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const mount = async () => { root = createRoot(host); await act(async () => root.render(<WeeklyCampaign />)); await flush(); };
const tap = async (label) => { await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent === label).click()); await flush(); };
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  posts = [];
  view = { current, last: null };
  reply = () => Response.json({ counted: true, answer: posts.at(-1).answer });
  vi.stubGlobal("fetch", vi.fn(async (path, o) => {
    if (o?.method === "POST") { posts.push(JSON.parse(o.body)); return reply(); }
    return view instanceof Error ? Promise.reject(view) : Response.json(view);
  }));
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

test("adds nothing to the page when no campaign is approved, or the call fails", async () => {
  view = { current: null, last: null };
  await mount();
  expect(host.innerHTML).toBe("");
  await act(async () => root.unmount());
  view = new Error("offline");
  await mount();
  expect(host.innerHTML).toBe("");
});
test("one tap answers without a sign-in, and a return visit remembers it", async () => {
  localStorage.setItem("favour_cid", "device-1");
  await mount();
  expect(host.querySelector("a").href).toBe("https://example.invalid/");
  expect(host.querySelector("[aria-pressed=true],[disabled]")).toBeNull();
  await tap("Second");
  expect(posts).toEqual([{ id: "w1", answer: "b", cid: "device-1" }]);
  expect(host.textContent).toContain("Your answer: Second.");
  expect(host.querySelectorAll("button")).toHaveLength(0);
  await act(async () => root.unmount());
  await mount();
  expect(host.textContent).toContain("Your answer: Second.");
});
test("a failed save says so and keeps the answers open", async () => {
  reply = () => Response.json({ error: "Your answer was not saved. Try again." }, { status: 503 });
  await mount();
  await tap("First");
  expect(host.querySelector("[role=alert]").textContent).toBe("Your answer was not saved. Try again.");
  expect(host.querySelectorAll("button")).toHaveLength(3);
});
test("last week's result: real counts, and no number when empty or unavailable", async () => {
  const last = (result) => ({ current: null, last: { project: "SYNTHETIC", question: "Which one?", result } });
  view = last({ state: "counted", total: 3, answers: [{ label: "First", count: 1 }, { label: "Second", count: 2 }] });
  await mount();
  expect(host.textContent).toContain("Second: 2 of 3");
  for (const [state, text] of [["empty", "Nobody answered last week."], ["unavailable", "The result could not load."]]) {
    await act(async () => root.unmount());
    view = last({ state });
    await mount();
    expect(host.textContent).toContain(text);
    expect(host.textContent).not.toMatch(/\d/);
  }
});
