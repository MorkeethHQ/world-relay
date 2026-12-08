import { getRedis } from "./redis";

type Hash = `0x${string}`;
const key = (address: Hash, id: Hash) => `escrow-refund:${address.toLowerCase()}:${id.toLowerCase()}`;
const REFUND_RETRY_MS = 15 * 60_000;

type RefundAttempt = { raw: string | null; pending: boolean; hash: Hash | null; retryAt: number };

export async function readRefundAttempt(address: Hash, id: Hash): Promise<RefundAttempt> {
  const raw = await getRedis()?.get<string>(key(address, id)) ?? null;
  const [hash, retryAt] = raw?.split(":") ?? [];
  return {
    raw,
    pending: raw?.startsWith("pending:") ?? false,
    hash: /^0x[0-9a-f]{64}$/i.test(hash ?? "") ? hash as Hash : null,
    retryAt: Number(retryAt) || 0,
  };
}

const RESERVE = `
  if (redis.call("GET", KEYS[1]) or "") ~= ARGV[1] then return 0 end
  redis.call("SET", KEYS[1], ARGV[2], "PX", ARGV[3])
  return 1
`;

export async function reserveRefundAttempt(address: Hash, id: Hash, attempt: RefundAttempt): Promise<string | null> {
  if (attempt.pending) return null;
  const reservation = `pending:${crypto.randomUUID()}`;
  const reserved = await getRedis()?.eval(RESERVE, [key(address, id)], [attempt.raw ?? "", reservation, REFUND_RETRY_MS]);
  return reserved === 1 ? reservation : null;
}

// A saved hash gets time to land. After that, the caller has already checked
// that the contract is still funded and preflights the single-shot refund again.
export async function refundRetryReady(
  attempt: RefundAttempt,
  getReceipt: (hash: Hash) => Promise<{ transactionHash: Hash; status: string }>,
): Promise<boolean> {
  if (attempt.pending) return false;
  if (!attempt.hash || Date.now() >= attempt.retryAt) return true;
  try {
    const receipt = await getReceipt(attempt.hash);
    return receipt.transactionHash.toLowerCase() === attempt.hash.toLowerCase() && receipt.status === "reverted";
  } catch {
    return false;
  }
}

const SAVE_HASH = `
  if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call("SET", KEYS[1], ARGV[2])
  return 1
`;

const historyKey = (address: Hash, id: Hash) => `${key(address, id)}:hashes`;

export async function refundSubmissionHashes(address: Hash, id: Hash): Promise<Hash[]> {
  return await getRedis()?.smembers<Hash[]>(historyKey(address, id)) ?? [];
}

export async function saveRefundHash(address: Hash, id: Hash, reservation: string, hash: Hash): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  // Retain every identity because an earlier attempt may confirm after a retry reserves the slot.
  await redis.sadd(historyKey(address, id), hash);
  return await redis.eval(SAVE_HASH, [key(address, id)], [reservation, `${hash}:${Date.now() + REFUND_RETRY_MS}`]) === 1;
}
