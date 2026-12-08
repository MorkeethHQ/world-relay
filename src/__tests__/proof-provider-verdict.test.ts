import { afterEach, expect, it, vi } from "vitest";
import { verifyProof, verifyProofConsensus } from "@/lib/verify-proof";

const provider = vi.hoisted(() => ({ claude: "", router: "" }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: async () => ({ content: [{ type: "text", text: provider.claude }] }) };
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  { verdict: "pass", reasoning: "Looks complete" },
  { verdict: "pass", reasoning: "Looks complete", confidence: 1.1 },
  { verdict: "pass", reasoning: "   ", confidence: 0.9 },
])("rejects malformed initial passes", async (output) => {
  provider.claude = JSON.stringify(output);
  expect((await verifyProof("Write a review", [], "Review")).verdict).toBe("flag");
});

it.each(["Claude", "OpenRouter"])("omits a malformed %s pass from consensus", async (malformed) => {
  const invalid = JSON.stringify({ verdict: "pass", reasoning: "Looks complete", confidence: 2 });
  const valid = JSON.stringify({ verdict: "flag", reasoning: "Needs review", confidence: 0.8 });
  provider.claude = malformed === "Claude" ? invalid : valid;
  provider.router = malformed === "OpenRouter" ? invalid : valid;
  vi.stubEnv("OPENROUTER_API_KEY", "fixture");
  vi.stubGlobal("fetch", async () => Response.json({ choices: [{ message: { content: provider.router } }] }));
  const outcome = await verifyProofConsensus("Write a review", [], "Review");
  expect(outcome.verdict).toBe("flag");
  expect(outcome.models.filter((model) => model.verdict === "pass")).toEqual([]);
});
