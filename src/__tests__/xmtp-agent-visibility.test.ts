import { expect, it, vi } from "vitest";
import { processAgentQuery } from "@/lib/xmtp-agent";

vi.mock("@/lib/store", () => ({
  listTasks: async () => [
    { id: "private", status: "open", hiddenAt: "2026-12-01", description: "Private fixture", location: "Private location", rewardType: "points", bountyUsdc: 100 },
    { id: "visible", status: "open", description: "Public fixture", location: "Public location", rewardType: "points", bountyUsdc: 10 },
  ],
}));

it("uses only public favours when answering the XMTP discovery chat", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", undefined);
  try {
    expect(await processAgentQuery("Show available favours")).toContain("Public fixture");
  } finally {
    vi.unstubAllEnvs();
  }
});
