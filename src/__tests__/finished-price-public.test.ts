import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// THE POSTED PRICE STAYS SHOWN ON FINISHED FAVOURS (Oscar, 8 Dec 2026:
// favour10-hide-finished-price-8dec, "NO, KEEP IT SHOWN").
// Guests lost the settlement details of a paid or refunded favour (f316ee4).
// The posted price is not a settlement detail: a guest still gets bountyUsdc,
// and the escrow panel headline still reads it from the task, not the chain.

const tasks = vi.hoisted(() => new Map<string, Record<string, unknown>>());
vi.mock("@/lib/store", () => ({ getTask: async (id: string) => tasks.get(id), setOnChainId: async () => {} }));
vi.mock("@/lib/redis", () => ({ getRedis: () => null }));
vi.mock("@/lib/escrow", () => ({ isEscrowTaskFunded: async () => false }));

import { GET } from "@/app/api/tasks/[id]/route";

const POSTER = "0x1000000000000000000000000000000000000a01";
const HELPER = "0x2000000000000000000000000000000000000b02";
const base = {
  poster: POSTER, claimant: HELPER, category: "custom", description: "TEST DATA favour",
  location: "Paris", lat: 0, lng: 0, bountyUsdc: 3.5, deadline: new Date(Date.now() + 864e5).toISOString(),
  createdAt: new Date().toISOString(), escrowV2Address: "0x9000000000000000000000000000000000000f09",
};
const FINISHED: Record<string, Record<string, unknown>> = {
  paid: { ...base, id: "t-paid", status: "completed", settlementTx: "0x" + "a".repeat(64) },
  refunded: { ...base, id: "t-refunded", status: "expired", escrowV2RefundTx: "0x" + "b".repeat(64) },
};

describe("posted price on a finished favour", () => {
  for (const [name, task] of Object.entries(FINISHED)) {
    it(`a guest still sees the posted price of a ${name} favour`, async () => {
      tasks.set(task.id as string, task);
      const res = await GET(new NextRequest(`http://localhost/api/tasks/${task.id}`), { params: Promise.resolve({ id: task.id as string }) });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.task.bountyUsdc).toBe(3.5);
    });
  }

  it("the escrow panel headline reads the posted price from the task, not the chain", () => {
    const src = readFileSync(join(process.cwd(), "src/app/task/[id]/page.tsx"), "utf8");
    const panel = src.slice(src.indexOf("function EscrowV2Panel"), src.indexOf("function DisputeActions"));
    expect(panel).toMatch(/text-\[48px\][^\n]*\n\s*\{usd\(task\.bountyUsdc\)\}/);
  });
});
