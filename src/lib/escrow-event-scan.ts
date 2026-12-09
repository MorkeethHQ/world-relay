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
  async function find(fromBlock: bigint, toBlock: bigint) {
    const logs = await client.getLogs({ address, fromBlock, toBlock });
    return logs.find((log) => log.transactionHash && matches(log))?.transactionHash ?? null;
  }
  async function scanBackwards(from: bigint, chunks: number) {
    let end = from;
    for (let i = 0; i < chunks && end >= BigInt(0); i++) {
      const start = end >= BLOCKS ? end - BLOCKS + BigInt(1) : BigInt(0);
      const hit = await find(start, end);
      if (hit) return { hit, next: end };
      end = start - BigInt(1);
    }
    return { hit: null, next: end };
  }
  const recent = await scanBackwards(head, 30);
  if (recent.hit || !historical || recent.next < BigInt(0)) return recent.hit;

  const redis = getRedis();
  const cursorKey = `escrow:event-scan:${address.toLowerCase()}:${topic.toLowerCase()}:${id.toLowerCase()}`;
  const prior = await redis?.get<{ next: string; coveredHead?: string }>(cursorKey);
  const position = prior?.coveredHead && /^\d+$/.test(prior.coveredHead) && /^-?\d+$/.test(prior.next)
    ? { next: BigInt(prior.next), coveredHead: BigInt(prior.coveredHead) }
    : { next: recent.next, coveredHead: head };

  // Even if the chain advanced beyond the recent window, cover that gap on
  // retries. Walk it forward and older history backward. Neither cursor moves
  // past an event until its caller can finish booking it.
  let gap = position.coveredHead + BigInt(1);
  for (let i = 0; i < 10 && gap <= recent.next; i++) {
    const chunkEnd = gap + BLOCKS - BigInt(1);
    const end = chunkEnd < recent.next ? chunkEnd : recent.next;
    const hit = await find(gap, end);
    if (hit) return hit;
    gap = end + BigInt(1);
  }
  const gapCoveredThrough = gap > recent.next ? head : gap - BigInt(1);
  const coveredHead = gapCoveredThrough > position.coveredHead ? gapCoveredThrough : position.coveredHead;
  const older = await scanBackwards(position.next, 10);
  if (!older.hit) await redis?.set(cursorKey, { next: older.next.toString(), coveredHead: coveredHead.toString() });
  return older.hit;
}
