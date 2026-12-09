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
    lpush: async () => 1,
    ltrim: async () => "OK",
    lrange: async () => ["public", "hidden", "welcome", "missing"].map((taskId) =>
      JSON.stringify({ type: "task:verified", data: { taskId }, ts: 10 })),
  }),
}));

import { addClient, broadcastEvent, getRecentEvents, removeClient } from "@/lib/sse";

it("replays only events whose task is currently public", async () => {
  const events = await getRecentEvents(1);
  expect(events.map((event) => event.data.taskId)).toEqual(["public"]);
});

it("delivers live guest events only when the current task is public", async () => {
  const enqueue = vi.fn();
  const controller = { enqueue } as unknown as ReadableStreamDefaultController;
  addClient(controller);
  try {
    for (const taskId of ["hidden", "welcome", "missing", "public"]) {
      await broadcastEvent("task:claimed", { taskId });
    }
    const ids = enqueue.mock.calls.map(([bytes]) =>
      JSON.parse(new TextDecoder().decode(bytes).split("data: ")[1]).taskId);
    expect(ids).toEqual(["public"]);
  } finally {
    removeClient(controller);
  }
});

it("scrubs wallet text in events before delivering to a guest", async () => {
  const enqueue = vi.fn();
  const controller = { enqueue } as unknown as ReadableStreamDefaultController;
  addClient(controller);
  try {
    const wallet = "0x" + "aa".repeat(20);
    await broadcastEvent("task:created", { taskId: "public", description: `Help ${wallet}`, location: wallet });
    const data = new TextDecoder().decode(enqueue.mock.calls[0][0]);
    expect(data).not.toContain(wallet);
  } finally {
    removeClient(controller);
  }
});
