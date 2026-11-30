import { getRedis } from "./redis";

type FundingTarget = { address: `0x${string}`; version: number };

const intentKey = (taskId: string) => `escrow-funding-intent:${taskId}`;

export async function getEscrowFundingIntent(taskId: string): Promise<FundingTarget | null> {
  const redis = getRedis();
  if (!redis) throw new Error("Funding intent storage unavailable");
  const target = await redis.get<FundingTarget>(intentKey(taskId));
  if (target && (!/^0x[0-9a-f]{40}$/i.test(target.address) || ![3, 4].includes(target.version))) {
    throw new Error("Invalid stored funding intent");
  }
  return target;
}

export async function reserveEscrowFundingTarget(taskId: string, target: FundingTarget): Promise<boolean> {
  const redis = getRedis();
  if (!redis) throw new Error("Funding intent storage unavailable");
  // A wallet may retain a prepared operation after the request ends.
  if (await redis.set(intentKey(taskId), target, { nx: true })) return true;
  const existing = await getEscrowFundingIntent(taskId);
  return existing?.version === target.version && existing.address.toLowerCase() === target.address.toLowerCase();
}
