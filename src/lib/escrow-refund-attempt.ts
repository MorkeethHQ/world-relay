import { getRedis } from "./redis";

type Hash = `0x${string}`;
const key = (address: Hash, id: Hash) => `escrow-refund:${address.toLowerCase()}:${id.toLowerCase()}`;

export async function readRefundAttempt(address: Hash, id: Hash): Promise<Hash | "pending" | null> {
  return await getRedis()?.get<Hash | "pending">(key(address, id)) ?? null;
}

export async function reserveRefundAttempt(address: Hash, id: Hash): Promise<boolean> {
  return !!await getRedis()?.set(key(address, id), "pending", { nx: true });
}

export async function saveRefundHash(address: Hash, id: Hash, hash: Hash): Promise<void> {
  if (!await getRedis()?.set(key(address, id), hash)) throw new Error("Refund hash could not be saved");
}
