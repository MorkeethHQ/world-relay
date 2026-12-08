import { describe, it, expect, beforeEach, vi } from "vitest";

// FAVOUR11 cold review, finding 6 (8 Dec 2026). Both refund sweeps write a
// "pending" marker before they send. It had no expiry: if the send threw, or the
// worker died before saving the hash, every later sweep skipped that funded
// favour for good. The marker now expires, so a later sweep re-reads the chain
// and tries again. The contract's refund is single-shot, so a retry cannot pay
// twice: a second send after a mined refund reverts.

const clock = vi.hoisted(() => ({ now: 0 }));
const kv = vi.hoisted(() => new Map<string, { v: string; until: number | null }>());
const evals = vi.hoisted(() => [] as Array<{ script: string; keys: string[]; args: string[] }>);
vi.mock("@/lib/redis", () => {
  const live = (k: string) => { const e = kv.get(k); if (e && e.until !== null && clock.now >= e.until) { kv.delete(k); return undefined; } return e; };
  return {
    getRedis: () => ({
      get: async (k: string) => live(k)?.v ?? null,
      set: async (k: string, v: string, o?: { nx?: boolean; px?: number }) => {
        if (o?.nx && live(k)) return null;
        kv.set(k, { v, until: o?.px ? clock.now + o.px : null });
        return "OK";
      },
      eval: async (script: string, keys: string[], args: string[]) => {
        evals.push({ script, keys, args });
        if (live(keys[0])?.v !== args[0] || live(keys[1])) return 0;
        const px = /"PX"/.test(script) ? Number(args[1]) : null;
        kv.set(keys[0], { v: "pending", until: px ? clock.now + px : null });
        kv.set(keys[1], { v: args[0], until: null });
        return 1;
      },
    }),
  };
});

import { readRefundAttempt, reserveRefundAttempt, saveRefundHash } from "@/lib/escrow-refund-attempt";

const ADDR = ("0x" + "ab".repeat(20)) as `0x${string}`;
const ID = ("0x" + "01".repeat(32)) as `0x${string}`;
const OLD = ("0x" + "ee".repeat(32)) as `0x${string}`;
const HOUR = 3600_000;

beforeEach(() => { clock.now = 1_000_000; kv.clear(); evals.length = 0; });

describe("a refund that never saved its hash is retried later, not skipped for good", () => {
  it("first attempt: the pending marker blocks a second sender now, and expires within the hour", async () => {
    expect(await reserveRefundAttempt(ADDR, ID)).toBe(true);
    expect(await reserveRefundAttempt(ADDR, ID)).toBe(false);
    expect(await readRefundAttempt(ADDR, ID)).toBe("pending");
    clock.now += HOUR;
    expect(await readRefundAttempt(ADDR, ID)).toBeNull();
    expect(await reserveRefundAttempt(ADDR, ID)).toBe(true);
  });

  it("retry after a reverted refund: the new pending marker also expires", async () => {
    await saveRefundHash(ADDR, ID, OLD);
    expect(await reserveRefundAttempt(ADDR, ID, OLD)).toBe(true);
    expect(await readRefundAttempt(ADDR, ID)).toBe("pending");
    clock.now += HOUR;
    expect(await readRefundAttempt(ADDR, ID)).toBeNull();
  });

  it("a saved hash does not expire", async () => {
    expect(await reserveRefundAttempt(ADDR, ID)).toBe(true);
    await saveRefundHash(ADDR, ID, OLD);
    clock.now += 30 * 24 * HOUR;
    expect(await readRefundAttempt(ADDR, ID)).toBe(OLD);
  });
});
