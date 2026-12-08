import { describe, it, expect, beforeEach, vi } from "vitest";
import { createMemoryRedis } from "./helpers/memory-redis";

// FAVOUR13 cold review round 1, findings 2 and 3 (8 Dec 2026). Store
// transitions read a row, decided, and wrote the whole row back. A refund, a
// payout or a new claim saved in between was erased, or the decision landed on
// the next helper's claim. Every transition now writes only if the row is still
// the one it read, and re-checks its guards on the new row if not. TEST DATA.

const mem = vi.hoisted(() => ({ current: null as ReturnType<typeof import("./helpers/memory-redis").createMemoryRedis> | null, onFirstRead: null as null | (() => void) }));
vi.mock("@/lib/redis", () => ({ getRedis: () => mem.current!.client }));

import { createTask, claimTask, submitProof, completeTask, markSettlementPending, resolveFollowUp, setFollowUp, posterConfirm, getTask } from "@/lib/store";
import { decidedFrom } from "@/lib/claim-epoch";
import { getTask as readRowForDecision } from "@/lib/store";
const decisionFor = async (id: string) => decidedFrom((await readRowForDecision(id))!);

const ANA = "0x" + "a1".repeat(20);
const BEN = "0x" + "b2".repeat(20);
const key = (id: string) => `task:${id}`;
const row = async (id: string) => JSON.parse(JSON.stringify(await mem.current!.client.get(key(id))));
const put = (id: string, r: unknown) => mem.current!.client.set(key(id), JSON.stringify(r));

beforeEach(() => {
  mem.current = createMemoryRedis();
  // Run a hook right after the first read of a task row, by either read path.
  const c = mem.current.client as any;
  const get = c.get, ev = c.eval;
  const fire = async () => { const h = mem.onFirstRead; if (h) { mem.onFirstRead = null; await h(); } };
  c.get = async (k: string) => { const v = await get(k); if (k.startsWith("task:")) await fire(); return v; };
  c.eval = async (s: string, k: string[], a: unknown[]) => { const v = await ev(s, k, a); if (s.includes("redis.sha1hex(v)") && String(k[0]).startsWith("task:")) await fire(); return v; };
});

async function funded(version: number) {
  const t = await createTask({ poster: "p", description: "TEST DATA paid", location: "x", bountyUsdc: 5, deadlineHours: 1 } as any);
  await claimTask(t.id, ANA);
  const r = await row(t.id);
  Object.assign(r, { rewardType: "usdc-v2", escrowTxHash: "0x" + "ab".repeat(32), escrowV2Address: "0x" + "cd".repeat(20), escrowV2Version: version });
  await put(t.id, r);
  const saved = await submitProof(t.id, "url", "TEST DATA proof", null, ANA, undefined, { boundPayee: ANA });
  return { id: t.id, ps: saved!.proofSubmissionId! };
}

describe("a transition never writes over a newer row", () => {
  it("a refund saved while a pass is applied is kept, and the pass is refused", async () => {
    const { id, ps } = await funded(3);
    mem.onFirstRead = async () => {
      const r = await row(id);
      Object.assign(r, { escrowV2RefundTx: "0x" + "ee".repeat(32), status: "expired" });
      await put(id, r);
    };
    const out = await completeTask(id, { verdict: "pass", reasoning: "ok", confidence: 0.9 }, { ...(await decisionFor(id)), claimant: ANA, proofSubmissionId: ps });
    expect(out).toBeNull();
    const after = (await getTask(id))!;
    expect(after.escrowV2RefundTx).toBe("0x" + "ee".repeat(32));
    expect(after.status).toBe("expired");
  });

  it("settlement pending is never written over a payout already saved", async () => {
    const { id } = await funded(4);
    const r = await row(id);
    Object.assign(r, { status: "completed", settlementTx: "0x" + "5e".repeat(32) });
    await put(id, r);
    expect(await markSettlementPending(id)).toBeNull();
    const after = (await getTask(id))!;
    expect(after.settlementTx).toBe("0x" + "5e".repeat(32));
    expect(after.pendingRelease).toBe(false);
  });

  it("a follow-up verdict on Ana's proof does not land on Ben's later claim (FavourPots)", async () => {
    const { id, ps } = await funded(4);
    await completeTask(id, { verdict: "flag", reasoning: "unclear", confidence: 0.7 }, await decisionFor(id));
    await setFollowUp(id, "Which shelf?", 0.7, await decisionFor(id));
    // Meanwhile Ana's proof was declined, and Ben claimed and sent his own proof.
    const r = await row(id);
    Object.assign(r, { claimant: BEN, proofSubmissionId: "ben-proof", proofNote: "TEST DATA ben", verificationResult: { verdict: "flag", reasoning: "x", confidence: 0.7 } });
    await put(id, r);
    const out = await resolveFollowUp(id, { verdict: "pass", reasoning: "ok", confidence: 0.9 }, { ...(await decisionFor(id)), claimant: ANA, proofSubmissionId: ps });
    expect(out).toBeNull();
    const after = (await getTask(id))!;
    expect(after.status).toBe("claimed");
    expect(after.claimant).toBe(BEN);
  });
});

// FAVOUR13 cold review round 2, findings 4 and 8.
describe("review state belongs to one proof, and a late pass takes its slot first", () => {
  it("a new proof drops the old flag and follow-up, and a stale question is refused", async () => {
    const t = await createTask({ poster: "p", description: "TEST DATA", location: "x", bountyUsdc: 5, deadlineHours: 1, rewardType: "points" } as any);
    const first = await submitProof(t.id, "url", "first", null, ANA);
    await completeTask(t.id, { verdict: "flag", reasoning: "unclear", confidence: 0.7 }, await decisionFor(t.id));
    await setFollowUp(t.id, "Which shelf?", 0.7, await decisionFor(t.id));
    const second = await submitProof(t.id, "url2", "second", null, ANA);
    expect(second!.verificationResult).toBeNull();
    expect(second!.aiFollowUp).toBeNull();
    expect(await setFollowUp(t.id, "Old question", 0.7, { ...(await decisionFor(t.id)), proofSubmissionId: first!.proofSubmissionId! })).toBeNull();
    expect((await getTask(t.id))!.aiFollowUp).toBeNull();
  });

  it("if the completer slot cannot be written, the late pass is not committed", async () => {
    const t = await createTask({ poster: "p", description: "TEST DATA multi", location: "x", bountyUsdc: 5, deadlineHours: 1, rewardType: "points", maxCompletions: 10 } as any);
    await submitProof(t.id, "url", "answer", null, ANA);
    await completeTask(t.id, { verdict: "flag", reasoning: "unclear", confidence: 0.5 }, await decisionFor(t.id));
    const c = mem.current!.client as any;
    const sadd = c.sadd;
    c.sadd = async (k: string, m: string) => { if (k.includes("completed")) throw new Error("TEST DATA: slot write failed"); return sadd(k, m); };
    await expect(posterConfirm(t.id, true, await decisionFor(t.id))).rejects.toThrow();
    c.sadd = sadd;
    const after = (await getTask(t.id))!;
    expect(after.status).toBe("claimed");
    expect(after.claimant).toBe(ANA);
    expect(after.proofNote).toBe("answer");
  });
});
