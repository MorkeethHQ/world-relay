import { getRedis } from "./redis";

type Hash = `0x${string}`;
const key = (address: Hash, id: Hash) => `escrow-refund:${address.toLowerCase()}:${id.toLowerCase()}`;

export async function readRefundAttempt(address: Hash, id: Hash): Promise<Hash | "pending" | null> {
  return await getRedis()?.get<Hash | "pending">(key(address, id)) ?? null;
}

// A "pending" marker expires (FAVOUR11 cold review, finding 6). Without an
// expiry, a send that threw or a worker that died before saving the hash left
// the funded favour skipped by every later sweep. After expiry the sweep re-reads
// the chain first: a refund that did land shows Refunded, and the contract's
// refund is single-shot, so a second send can only revert, never pay twice.
// Fifteen minutes is far longer than a send plus receipt on World Chain.
export const REFUND_PENDING_TTL_MS = 15 * 60_000;

const REPLACE_REVERTED = `
  if redis.call("GET", KEYS[1]) ~= ARGV[1] or redis.call("EXISTS", KEYS[2]) ~= 0 then return 0 end
  redis.call("SET", KEYS[1], "pending", "PX", ARGV[2])
  redis.call("SET", KEYS[2], ARGV[1])
  return 1
`;

export async function reserveRefundAttempt(address: Hash, id: Hash, reverted?: Hash): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  const attempt = key(address, id);
  if (!reverted) return !!await redis.set(attempt, "pending", { nx: true, px: REFUND_PENDING_TTL_MS });
  return await redis.eval(REPLACE_REVERTED, [attempt, `${attempt}:previous`], [reverted, String(REFUND_PENDING_TTL_MS)]) === 1;
}

export async function isRefundReverted(
  hash: Hash,
  getReceipt: (hash: Hash) => Promise<{ transactionHash: Hash; status: string }>,
): Promise<boolean> {
  try {
    const receipt = await getReceipt(hash);
    return receipt.transactionHash.toLowerCase() === hash.toLowerCase() && receipt.status === "reverted";
  } catch {
    return false;
  }
}

export async function saveRefundHash(address: Hash, id: Hash, hash: Hash): Promise<void> {
  if (!await getRedis()?.set(key(address, id), hash)) throw new Error("Refund hash could not be saved");
}
