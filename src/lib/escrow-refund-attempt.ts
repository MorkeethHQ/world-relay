import { getRedis } from "./redis";

type Hash = `0x${string}`;
const key = (address: Hash, id: Hash) => `escrow-refund:${address.toLowerCase()}:${id.toLowerCase()}`;

export async function readRefundAttempt(address: Hash, id: Hash): Promise<Hash | "pending" | null> {
  return await getRedis()?.get<Hash | "pending">(key(address, id)) ?? null;
}

const REPLACE_REVERTED = `
  if redis.call("GET", KEYS[1]) ~= ARGV[1] or redis.call("EXISTS", KEYS[2]) ~= 0 then return 0 end
  redis.call("MSET", KEYS[1], "pending", KEYS[2], ARGV[1])
  return 1
`;

export async function reserveRefundAttempt(address: Hash, id: Hash, reverted?: Hash): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false;
  const attempt = key(address, id);
  if (!reverted) return !!await redis.set(attempt, "pending", { nx: true });
  return await redis.eval(REPLACE_REVERTED, [attempt, `${attempt}:previous`], [reverted]) === 1;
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
