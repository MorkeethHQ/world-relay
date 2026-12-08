import { expect, it, vi } from "vitest";

const rows = vi.hoisted(() => ({
  public: { id: "public" },
  hidden: { id: "hidden", hiddenAt: "2026-12-08T19:00:00Z" },
  welcome: { id: "welcome", welcomeFor: "fixture" },
}));

vi.mock("@/lib/store", () => ({
  getTask: async (id: keyof typeof rows) => rows[id],
}));
vi.mock("@/lib/redis", () => ({
  getRedis: () => ({
    lrange: async () => ["public", "hidden", "welcome", "missing"].map((taskId) =>
      JSON.stringify({ type: "task:verified", data: { taskId }, ts: 10 })),
  }),
}));

import { getRecentEvents } from "@/lib/sse";

it("replays only events whose task is currently public", async () => {
  const events = await getRecentEvents(1);
  expect(events.map((event) => event.data.taskId)).toEqual(["public"]);
});
