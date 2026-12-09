import { expect, it, vi } from "vitest";
import { createMemoryRedis } from "./helpers/memory-redis";
import { scanEscrowEvent } from "@/lib/escrow-event-scan";

const fixtures = vi.hoisted(() => ({ redis: null as ReturnType<typeof createMemoryRedis> | null }));
vi.mock("@/lib/redis", () => ({ getRedis: () => fixtures.redis?.client }));

it("covers the new interval when the chain advances beyond the recent window", async () => {
  fixtures.redis = createMemoryRedis();
  const [address, topic, id, hash] = ["0xaa", "0xbb", "0xcc", "0xdd"] as const;
  let head = BigInt(10_000);
  const receiptBlock = BigInt(10_050);
  const client = {
    getBlockNumber: async () => head,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
      fromBlock <= receiptBlock && toBlock >= receiptBlock ? [{ transactionHash: hash, topics: [topic, id] }] : [],
  } as const;

  expect(await scanEscrowEvent(client, address, topic, id, true)).toBeNull();
  head = BigInt(16_000);
  expect(await scanEscrowEvent(client, address, topic, id, true)).toBe(hash);
});
