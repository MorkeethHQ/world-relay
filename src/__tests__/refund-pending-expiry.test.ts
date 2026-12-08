import { describe, it, expect, beforeEach, vi } from "vitest";

// FAVOUR11 cold review, finding 6 (8 Dec 2026). Both refund sweeps write a
// "pending" marker before they send. It had no expiry: if the send threw, or the
// worker died before saving the hash, every later sweep skipped that funded
// favour for good. The marker now expires, so a later sweep re-reads the chain
// and tries again. The contract's refund is single-shot, so a retry cannot pay
// twice: a second send after a mined refund reverts.

const clock = vi.hoisted(() => ({ now: 0 }));
const kv = vi.hoisted(() => new Map<string, { v: string; until: number | null }>());
vi.mock("@/lib/redis", () => {
  const live = (k: string) => {
    const entry = kv.get(k);
    if (entry && entry.until !== null && clock.now >= entry.until) { kv.delete(k); return undefined; }
    return entry;
  };
  return {
    getRedis: () => ({
      get: async (key: string) => live(key)?.v ?? null,
      sadd: async () => 1,
    eval: async (_script: string, [key]: string[], [expected, next, ttl]: [string, string, number?]) => {
        if ((live(key)?.v ?? "") !== expected) return 0;
        kv.set(key, { v: next, until: ttl ? clock.now + ttl : null });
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

beforeEach(() => { clock.now = 1_000_000; kv.clear(); });

const read = () => readRefundAttempt(ADDR, ID);
const reserve = async () => reserveRefundAttempt(ADDR, ID, await read());

describe("refund reservation", () => {
  it("blocks a second sender and releases a reservation that never saved a hash", async () => {
    const first = await reserve();
    expect(first).toBeTruthy();
    expect(await reserve()).toBeNull();
    expect(await read()).toMatchObject({ pending: true });
    clock.now += HOUR;
    expect(await read()).toMatchObject({ pending: false, raw: null });
    expect(await reserve()).toBeTruthy();
  });

  it("a sender from an expired reservation cannot overwrite the next attempt", async () => {
    const first = (await reserve())!;
    clock.now += HOUR;
    const second = (await reserve())!;
    await saveRefundHash(ADDR, ID, first, OLD);
    expect(await read()).toMatchObject({ pending: true, raw: second });
  });

  it("keeps a submitted hash after the reservation expires", async () => {
    const reservation = (await reserve())!;
    await saveRefundHash(ADDR, ID, reservation, OLD);
    clock.now += 30 * 24 * HOUR;
    expect(await read()).toMatchObject({ hash: OLD, pending: false });
  });
});
