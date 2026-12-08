import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { createMemoryRedis } from "./helpers/memory-redis";

// FAVOUR12 round 2, finding 4 (8 Dec 2026). PATCH read the task, checked the
// session, looked up the agent, then wrote back the whole row it had read. A
// settlement recorded in between was erased. Now PATCH writes only the agent,
// onto the row as it is at write time. TEST DATA throughout.

const mem = vi.hoisted(() => ({ current: null as ReturnType<typeof import("./helpers/memory-redis").createMemoryRedis> | null, onFirstGet: null as null | (() => Promise<void>) }));
vi.mock("@/lib/redis", () => ({ getRedis: () => mem.current!.client }));
vi.mock("@/lib/track", () => ({ trackEvent: async () => {} }));
vi.mock("@/lib/escrow", () => ({ isEscrowTaskFunded: async () => false }));

import { PATCH } from "@/app/api/tasks/[id]/route";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";
import { createTask, getTask } from "@/lib/store";

const POSTER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SETTLE = "0x" + "5e".repeat(32);

beforeEach(() => {
  process.env.SESSION_SECRET = "test-secret";
  mem.current = createMemoryRedis();
  const get = mem.current.client.get;
  mem.current.client.get = async (k: string) => {
    const v = await get(k);
    const hook = mem.onFirstGet;
    if (hook && k.startsWith("task:")) { mem.onFirstGet = null; await hook(); }
    return v;
  };
});

describe("PATCH /api/tasks/[id] writes the agent onto the current row", () => {
  it("a settlement recorded after PATCH read the task survives the agent write", async () => {
    const t = await createTask({ poster: POSTER, description: "TEST DATA: check the shelf", location: "Paris", bountyUsdc: 1, deadlineHours: 24 } as any);
    // Right after PATCH reads the task, the settlement path records a payout.
    mem.onFirstGet = async () => {
      const row = JSON.parse(JSON.stringify(await getTask(t.id)));
      row.settlementTx = SETTLE;
      row.status = "completed";
      await mem.current!.client.set(`task:${t.id}`, JSON.stringify(row));
    };
    const req = new NextRequest(`http://localhost/api/tasks/${t.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${issueSessionToken(POSTER, Date.now())}` },
      body: JSON.stringify({ agentId: "shelfwatch" }),
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: t.id }) });
    expect(res.status).toBe(200);
    const after = (await getTask(t.id))!;
    expect(after.agent?.id).toBe("shelfwatch");
    expect(after.settlementTx).toBe(SETTLE);
    expect(after.status).toBe("completed");
  });
});
