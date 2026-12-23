// The push and the chat line go out before the payment is tried. While payouts
// are closed they must not say it is coming, or promise when.
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ open: false, chat: [] as string[] }));
vi.mock("@/lib/server-payouts", () => ({ serverPayoutsOpen: async () => h.open }));
vi.mock("@/lib/messages", () => ({ addMessage: async (...a: unknown[]) => { h.chat.push(JSON.stringify(a)); } }));
vi.mock("@/lib/redis", () => ({ getRedis: () => null }));
vi.mock("@/lib/store", () => ({ getTask: async () => null }));

import { notifyVerified } from "@/lib/notifications";
import { postDisputeVerdict, postReEvaluationResult, postVerificationResult } from "@/lib/xmtp";

const HELPER = "0x" + "a1".repeat(20);
const all = async () => {
  const pushed: string[] = [];
  h.chat.length = 0;
  vi.stubEnv("WORLD_NOTIFICATION_API_KEY", "test"); vi.stubEnv("NEXT_PUBLIC_WORLD_APP_ID", "app_test");
  vi.stubGlobal("fetch", async (_: string, o: { body: string }) => { pushed.push(o.body); return new Response("{}"); });
  await notifyVerified(HELPER, 2, "usdc");
  await postVerificationResult("t", null, "pass", "ok", 2, 0.9, "usdc");
  await postReEvaluationResult("t", null, "pass", "ok", 2, 0.9, "usdc");
  await postDisputeVerdict("t", null, true, "ok", 2, 0.9, "usdc");
  return { pushed, chat: [...h.chat] };
};
beforeEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("says only that the proof was accepted while payouts are closed", async () => {
  h.open = false;
  const { pushed, chat } = await all();
  expect([pushed.length, chat.length]).toEqual([1, 3]);
  for (const text of [...pushed, ...chat]) {
    expect(text).toMatch(/accepted/i);
    expect(text).not.toMatch(/releas|ready|paid|sent|waiting|when payouts|runner/i);
  }
});
it("keeps the payment line while payouts are open", async () => {
  h.open = true;
  const { pushed, chat } = await all();
  expect(pushed[0]).toMatch(/ready for release/);
  for (const text of chat) expect(text).toMatch(/runner/i);
});
