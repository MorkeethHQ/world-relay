import { expect, it, vi } from "vitest";
import type { Task } from "@/lib/types";
import { createTaskThread, postToThread } from "@/lib/xmtp";

const fixture = vi.hoisted(() => ({
  task: null as Task | null,
  group: { id: "group-for-second-helper", sendText: vi.fn(async () => {}) },
  changeAfterRead: false,
  second: null as Task | null,
}));

vi.mock("@xmtp/node-sdk", () => ({
  Client: { create: async () => ({
    revokeAllOtherInstallations: async () => {},
    conversations: {
      createGroup: async () => fixture.group,
      list: async () => [fixture.group],
      sync: async () => {},
    },
  }) },
}));
vi.mock("@/lib/store", () => ({
  getTask: async () => {
    const read = fixture.task;
    if (fixture.changeAfterRead) {
      fixture.changeAfterRead = false;
      fixture.task = fixture.second;
      await createTaskThread(fixture.second!, fixture.second!.claimant!);
    }
    return read;
  },
}));
vi.mock("@/lib/messages", () => ({ addMessage: async () => {} }));
vi.mock("@/lib/redis", () => ({ getRedis: () => null }));
vi.mock("@/lib/xmtp-commands", () => ({ processIncomingMessage: async () => null }));
vi.mock("@/lib/xmtp-agent", () => ({ processAgentQuery: async () => null }));

it("delivers only messages scoped to the claim belonging to the selected group", async () => {
  vi.stubEnv("XMTP_WALLET_KEY", "0x" + "12".repeat(32));
  try {
    fixture.task = { id: "favour", poster: "poster", claimant: "first", claimId: "first-claim", description: "Fixture", location: "Online", rewardType: "points", bountyUsdc: 5 } as Task;
    fixture.second = { ...fixture.task, claimant: "second", claimId: "second-claim" };
    fixture.changeAfterRead = true;
    await postToThread("favour", "first-claim", "First helper's proof");
    await postToThread("favour", "second-claim", "Second helper's proof");
    expect(fixture.group.sendText.mock.calls).toEqual([["Second helper's proof"]]);
  } finally {
    vi.unstubAllEnvs();
  }
});
