import { getRedis } from "./redis";

type Hash = `0x${string}`;
type EventLog = { transactionHash: Hash | null; topics: readonly Hash[] };
type ScanClient = {
  getBlockNumber(): Promise<bigint>;
  getLogs(args: { address: Hash; fromBlock: bigint; toBlock: bigint }): Promise<EventLog[]>;
};

const BLOCKS = BigInt(100);

export async function scanEscrowEvent(
  client: ScanClient,
  address: Hash,
  topic: Hash,
  id: Hash,
  historical: boolean,
): Promise<Hash | null> {
  const head = await client.getBlockNumber();
  const matches = (log: EventLog) =>
    log.topics[0]?.toLowerCase() === topic.toLowerCase() && log.topics[1]?.toLowerCase() === id.toLowerCase();
  async function scan(from: bigint, chunks: number) {
    let end = from;
    for (let i = 0; i < chunks && end >= BigInt(0); i++) {
      const start = end >= BLOCKS ? end - BLOCKS + BigInt(1) : BigInt(0);
      const logs = await client.getLogs({ address, fromBlock: start, toBlock: end });
      const hit = logs.find(matches)?.transactionHash;
      if (hit) return { hit, next: end };
      end = start - BigInt(1);
    }
    return { hit: null, next: end };
  }
  const recent = await scan(head, 30);
  if (recent.hit || !historical || recent.next < BigInt(0)) return recent.hit;

  const redis = getRedis();
  const cursorKey = `escrow:event-scan:${address.toLowerCase()}:${topic.toLowerCase()}:${id.toLowerCase()}`;
  const prior = await redis?.get<{ next: string }>(cursorKey);
  const position = prior && /^-?\d+$/.test(prior.next) ? BigInt(prior.next) : recent.next;
  const older = await scan(position < recent.next ? position : recent.next, 10);
  if (!older.hit && older.next !== position) await redis?.set(cursorKey, { next: older.next.toString() });
  return older.hit;
}
