import Anthropic from "@anthropic-ai/sdk";
import type { Task } from "./types";
import type { VerificationResult } from "./verify-proof";
import { AGENT_REGISTRY } from "./agents";
import { rewardAmountLabel } from "./reward";

const HAIKU = "claude-haiku-4-5-20251001";

function getClient(): Anthropic | null {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  return new Anthropic();
}

function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) return fenced[1].trim();
  return text.trim();
}

function validConfidence(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function detectMediaType(base64: string): "image/jpeg" | "image/png" | "image/gif" | "image/webp" {
  if (base64.startsWith("/9j/")) return "image/jpeg";
  if (base64.startsWith("iVBOR")) return "image/png";
  if (base64.startsWith("R0lGO")) return "image/gif";
  if (base64.startsWith("UklGR")) return "image/webp";
  return "image/jpeg";
}

type ImageSource =
  | { type: "base64"; media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string }
  | { type: "url"; url: string };

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: ImageSource };

function isUrl(s: string): boolean {
  return s.startsWith("http://") || s.startsWith("https://");
}

// In production, proof images are stored as https blob URLs; in dev/tests they
// arrive as raw base64. Build the correct source type for each so the SDK does
// not treat a URL as base64 data.
function buildImageSource(img: string): ImageSource {
  return isUrl(img)
    ? { type: "url" as const, url: img }
    : { type: "base64" as const, media_type: detectMediaType(img), data: img };
}

function buildImageBlocks(images: string | string[]): ContentBlock[] {
  const arr = Array.isArray(images) ? images : [images];
  const blocks: ContentBlock[] = [];
  for (let i = 0; i < arr.length; i++) {
    if (arr.length > 1) {
      blocks.push({ type: "text" as const, text: `Photo ${i + 1} of ${arr.length}:` });
    }
    blocks.push({ type: "image" as const, source: buildImageSource(arr[i]) });
  }
  return blocks;
}

const CATEGORY_TIPS: Record<string, string> = {
  photo: "Focus on framing, clarity, and capturing the exact subject. Include context clues (signage, street names) that prove location.",
  delivery: "Photograph the item at the destination. Include any receipts, packaging labels, or handoff confirmation.",
  "check-in": "Capture current conditions clearly. Include timestamps or dateable context (newspapers, digital signs) if possible.",
  custom: "Follow the task description precisely. When in doubt, more context in the photo is better.",
};

export async function generateLocationBriefing(task: Task, agentId?: string): Promise<string | null> {
  const client = getClient();
  if (!client) return null;

  let personalityNote = "";
  if (agentId) {
    const agent = AGENT_REGISTRY[agentId.toLowerCase()];
    if (agent?.personality) {
      personalityNote = `\nYou are acting as ${agent.name}: ${agent.personality} Channel this personality in your briefing tone.`;
    }
  }

  try {
    const response = await client.messages.create({
      model: HAIKU,
      max_tokens: 200,
      system: `You are FAVOUR's AI scout. A new task was just posted. Generate a SHORT location-specific briefing for potential claimants. Include: best approach angle for photos, time-of-day tips, and one local context tip. Be specific to the EXACT location — reference street names, landmarks, nearby metro stops. Under 80 words. No greeting.${personalityNote}`,
      messages: [{
        role: "user",
        content: `Task: "${task.description}"\nLocation: ${task.location}\nCategory: ${task.category}\nReward: ${rewardAmountLabel(task)}`,
      }],
    });

    const text = response.content[0].type === "text" ? response.content[0].text : null;
    return text;
  } catch (err) {
    console.error("[AI-Chat] Location briefing error:", err);
    return null;
  }
}

export async function generateClaimBriefing(task: Task, agentId?: string): Promise<string | null> {
  const client = getClient();
  if (!client) return null;

  let personalityNote = "";
  if (agentId) {
    const agent = AGENT_REGISTRY[agentId.toLowerCase()];
    if (agent?.personality) {
      personalityNote = `\nYou are acting as ${agent.name}: ${agent.personality} Channel this personality in your briefing tone.`;
    }
  }

  try {
    const response = await client.messages.create({
      model: HAIKU,
      max_tokens: 200,
      system: `You are FAVOUR's AI assistant. A verified human just claimed a physical-world task. Generate a SHORT, friendly briefing with 3-4 specific tips for getting their proof photo verified on the first try. Be specific to THIS task — no generic advice. Use bullet points. Keep it under 100 words. No greeting, no sign-off.${personalityNote}`,
      messages: [{
        role: "user",
        content: `Task: "${task.description}"\nLocation: ${task.location}\nCategory: ${task.category}\nReward: ${rewardAmountLabel(task)}\n\nCategory tips: ${CATEGORY_TIPS[task.category] || CATEGORY_TIPS.custom}`,
      }],
    });

    const text = response.content[0].type === "text" ? response.content[0].text : null;
    return text;
  } catch (err) {
    console.error("[AI-Chat] Briefing error:", err);
    return null;
  }
}

export async function generateFollowUpQuestion(
  task: Task,
  proofImageBase64: string,
  initialVerdict: { reasoning: string; confidence: number }
): Promise<string | null> {
  const client = getClient();
  if (!client) return null;

  try {
    const response = await client.messages.create({
      model: HAIKU,
      max_tokens: 150,
      system: `You are FAVOUR's AI verifier. A proof photo was submitted but you're not fully confident it proves the task was completed. Ask ONE specific follow-up question to the claimant that would help you decide. Be conversational and specific — reference what you can see in the photo and what's missing. Under 60 words. No greeting.`,
      messages: [{
        role: "user",
        content: [
          {
            type: "text" as const,
            text: `Task: "${task.description}"\nLocation: ${task.location}\nInitial verdict: ${initialVerdict.reasoning} (confidence: ${Math.round(initialVerdict.confidence * 100)}%)\n\nWhat follow-up question would resolve the ambiguity?`,
          },
          {
            type: "image" as const,
            source: buildImageSource(proofImageBase64),
          },
        ],
      }],
    });

    const text = response.content[0].type === "text" ? response.content[0].text : null;
    return text;
  } catch (err) {
    console.error("[AI-Chat] Follow-up error:", err);
    return null;
  }
}

export async function evaluateFollowUp(
  task: Task,
  proofImages: string | string[],
  threadMessages: string,
  initialVerdict: { reasoning: string; confidence: number }
): Promise<VerificationResult & { unavailable?: true }> {
  // "unavailable": the re-evaluation did not run, or its answer was unreadable.
  // The route applies nothing and the follow-up stays pending (FAVOUR13 round 2,
  // finding 10).
  const client = getClient();
  if (!client) {
    return { verdict: "flag", reasoning: "AI unavailable — flagged for manual review", confidence: 0, unavailable: true };
  }

  try {
    const userContent: ContentBlock[] = [
      {
        type: "text" as const,
        text: `Task: "${task.description}"\nLocation: ${task.location}\n\nInitial verdict: ${initialVerdict.reasoning} (confidence: ${Math.round(initialVerdict.confidence * 100)}%)\n\nThread conversation after follow-up:\n${threadMessages}\n\nRe-evaluate this proof:`,
      },
      ...buildImageBlocks(proofImages),
    ];

    const response = await client.messages.create({
      model: HAIKU,
      max_tokens: 256,
      system: `You are FAVOUR's AI verifier re-evaluating a proof after receiving additional context from the claimant via chat.

You previously flagged this proof with medium confidence. Now the claimant has responded with more information. Re-evaluate considering BOTH the original photo(s) AND the new context from the conversation.

Respond with JSON only:
{"verdict": "pass" | "flag" | "fail", "reasoning": "One sentence", "confidence": 0.0-1.0}

Be fair — if the follow-up response resolves your concern, pass it. If it doesn't help, flag or fail.`,
      messages: [{ role: "user", content: userContent }],
    });

    const text = response.content[0].type === "text" ? response.content[0].text : "";
    const parsed = JSON.parse(extractJson(text));
    if (!["pass", "flag", "fail"].includes(parsed.verdict) || !validConfidence(parsed.confidence) || typeof parsed.reasoning !== "string" || !parsed.reasoning.trim()) throw new Error("unreadable re-evaluation");
    return { verdict: parsed.verdict, reasoning: parsed.reasoning, confidence: parsed.confidence };
  } catch (err) {
    console.error("[AI-Chat] Re-evaluation error:", err);
    return { verdict: "flag", reasoning: "Re-evaluation failed — flagged for manual review", confidence: 0, unavailable: true };
  }
}

export async function mediateDispute(
  task: Task,
  proofImages: string | string[] | null,
  threadMessages: string
): Promise<{ approved: boolean; reasoning: string; confidence: number; unavailable?: true }> {
  // "unavailable" means the mediation did not run. It is not a decline: the
  // route applies nothing (FAVOUR13 cold review round 1, finding 10).
  const client = getClient();
  if (!client) {
    return { approved: false, reasoning: "AI unavailable for dispute resolution", confidence: 0, unavailable: true };
  }

  try {
    const textBlock: ContentBlock = {
      type: "text" as const,
      text: `Task: "${task.description}"\nLocation: ${task.location}\nReward: ${rewardAmountLabel(task)}\nPoster: ${task.poster}\nClaimant: ${task.claimant}\n\nOriginal AI verdict: ${task.verificationResult?.reasoning || "N/A"} (confidence: ${Math.round((task.verificationResult?.confidence || 0) * 100)}%)\n\nFull thread conversation:\n${threadMessages}\n\nAnalyze all evidence and render your verdict:`,
    };

    const userContent: ContentBlock[] = proofImages
      ? [textBlock, ...buildImageBlocks(proofImages)]
      : [textBlock];

    const response = await client.messages.create({
      model: HAIKU,
      max_tokens: 300,
      system: `You are FAVOUR's AI dispute mediator. A task proof was flagged and the poster and claimant may have discussed it in the XMTP thread.

Review ALL evidence: the original proof photo(s), the AI's initial analysis, and the full conversation thread. Consider both sides fairly.

Respond with JSON only:
{"approved": true/false, "reasoning": "2-3 sentences explaining your decision, referencing specific evidence", "confidence": 0.0-1.0}

Be thorough but fair. If the proof fundamentally shows the task was done, approve even if imperfect. Only reject if the evidence clearly fails to prove completion.`,
      messages: [{ role: "user", content: userContent }],
    });

    const text = response.content[0].type === "text" ? response.content[0].text : "";
    const parsed = JSON.parse(extractJson(text));
    // Only a real boolean decides. "false" as a string used to approve
    // (FAVOUR13 round 2, finding 7); anything unreadable is "did not run".
    if (typeof parsed.approved !== "boolean" || !validConfidence(parsed.confidence) || typeof parsed.reasoning !== "string" || !parsed.reasoning.trim()) throw new Error("unreadable mediation");
    return { approved: parsed.approved, reasoning: parsed.reasoning, confidence: parsed.confidence };
  } catch (err) {
    console.error("[AI-Chat] Dispute mediation error:", err);
    return { approved: false, reasoning: "Dispute mediation failed — defaulting to poster review", confidence: 0, unavailable: true };
  }
}
