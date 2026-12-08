import { describe, it, expect, beforeEach, vi } from "vitest";

// FAVOUR13 cold review round 2, findings 7 and 10 (8 Dec 2026). A model answer
// that does not parse into a real decision is "did not run", never a verdict.
// "false" as a string used to approve a dispute. TEST DATA; the client is a double.
const reply = vi.hoisted(() => ({ text: "" }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class { messages = { create: async () => ({ content: [{ type: "text", text: reply.text }] }) }; },
}));
import { mediateDispute, evaluateFollowUp } from "@/lib/ai-chat";

const task = { id: "t1", description: "TEST DATA", location: "x", bountyUsdc: 5, rewardType: "usdc-v2", poster: "p", claimant: "c", verificationResult: null } as any;
beforeEach(() => { process.env.ANTHROPIC_API_KEY = "test-not-a-key"; });

describe("an unreadable model answer is not a decision", () => {
  it('dispute: approved "false" as a string does not approve', async () => {
    reply.text = '{"approved":"false","reasoning":"x","confidence":0.9}';
    const v = await mediateDispute(task, null, "");
    expect(v.unavailable).toBe(true);
    expect(v.approved).toBe(false);
  });
  it("dispute: a missing decision is not a decline", async () => {
    reply.text = '{"reasoning":"x"}';
    expect((await mediateDispute(task, null, "")).unavailable).toBe(true);
  });
  it.each(['{"approved":true,"reasoning":"ok"}', '{"approved":true,"reasoning":"ok","confidence":"0.9"}'])(
    "dispute: approval needs a valid confidence (%s)", async (text) => {
      reply.text = text;
      expect((await mediateDispute(task, null, "")).unavailable).toBe(true);
    },
  );
  it("follow-up: an approval with confidence outside the unit interval is unavailable", async () => {
    reply.text = '{"verdict":"pass","reasoning":"ok","confidence":1.1}';
    expect((await evaluateFollowUp(task, [], "", { reasoning: "", confidence: 0.5 })).unavailable).toBe(true);
  });
  it("dispute: a real boolean still decides", async () => {
    reply.text = '{"approved":true,"reasoning":"ok","confidence":0.9}';
    const v = await mediateDispute(task, null, "");
    expect(v.unavailable).toBeUndefined();
    expect(v.approved).toBe(true);
  });
  it("follow-up: an outage or an unreadable verdict is unavailable", async () => {
    reply.text = '{"verdict":"yes"}';
    expect((await evaluateFollowUp(task, [], "", { reasoning: "", confidence: 0.5 })).unavailable).toBe(true);
    delete process.env.ANTHROPIC_API_KEY;
    expect((await evaluateFollowUp(task, [], "", { reasoning: "", confidence: 0.5 })).unavailable).toBe(true);
  });
});
