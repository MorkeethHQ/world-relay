import { describe, it, expect, beforeEach, vi } from "vitest";
import { createMemoryRedis } from "./helpers/memory-redis";

// FAVOUR13 cold review round 2, finding 5 (8 Dec 2026). A favour keeps one
// message list. When it reopened, the next helper read the earlier helper's
// chat with the poster and the proof note the bot echoes. Measured here on the
// real store, messages lib and route. TEST DATA.

const mem = vi.hoisted(() => ({ current: null as ReturnType<typeof import("./helpers/memory-redis").createMemoryRedis> | null }));
vi.mock("@/lib/redis", () => ({ getRedis: () => mem.current!.client }));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));
vi.mock("@/lib/xmtp", () => ({ postUserMessage: async () => {} }));
vi.mock("@/lib/xmtp-commands", () => ({ processIncomingMessage: async () => null }));

import { GET } from "@/app/api/tasks/[id]/messages/route";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";
import { createTask, claimTask, submitProof, completeTask } from "@/lib/store";
import { addMessage, claimTag, SHARED } from "@/lib/messages";
import { decidedFrom } from "@/lib/claim-epoch";

const POSTER = "0x" + "aa".repeat(20);
const ANA = "0x" + "a1".repeat(20);
const BEN = "0x" + "b2".repeat(20);
const read = async (id: string, as: string) => {
  const res = await GET(new Request(`http://localhost/api/tasks/${id}/messages`, { headers: { cookie: `${SESSION_COOKIE}=${issueSessionToken(as, Date.now())}` } }) as any, { params: Promise.resolve({ id }) });
  return ((await res.json()).messages as Array<{ text: string }>).map((m) => m.text);
};
const tick = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret";
  process.env.SESSION_ENFORCE = "true";
  mem.current = createMemoryRedis();
});

describe("a helper reads only the thread of their own claim", () => {
  it("after a fail reopens the favour, Ben does not see Ana's chat or proof note; the poster sees both", async () => {
    const t = await createTask({ poster: POSTER, description: "TEST DATA: rate the cafe", location: "x", bountyUsdc: 3, deadlineHours: 24, rewardType: "points" } as any);
    await addMessage(t.id, "relay-bot", "TEST DATA: creation briefing", SHARED);
    await tick();
    const ana = (await claimTask(t.id, ANA))!;
    await tick();
    await addMessage(t.id, ANA, "TEST DATA: ana private note", claimTag(ana));
    const proof = (await submitProof(t.id, null, "TEST DATA: ana proof", null, ANA))!;
    await addMessage(t.id, "relay-bot", "Proof submitted: TEST DATA: ana proof", claimTag(proof));
    await completeTask(t.id, { verdict: "fail", reasoning: "no", confidence: 0.2 }, decidedFrom(proof));
    await tick();
    const ben = (await claimTask(t.id, BEN))!;
    await tick();
    await addMessage(t.id, BEN, "TEST DATA: ben hello", claimTag(ben));
    // The verdict on Ana's proof, posted late, stays in Ana's claim.
    await addMessage(t.id, "relay-bot", "TEST DATA: late verdict on ana", claimTag(proof));

    const seen = await read(t.id, BEN);
    // The creation briefing is for every helper; Ana's claim is not.
    expect(seen).toEqual(["TEST DATA: creation briefing", "TEST DATA: ben hello"]);
    const poster = await read(t.id, POSTER);
    expect(poster).toContain("TEST DATA: ana private note");
    expect(poster).toContain("TEST DATA: ben hello");
  });
});
