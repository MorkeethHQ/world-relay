import type { Redis } from "@upstash/redis";
import { getRedis } from "./redis";

const localHits = new Map<string, { count: number; resetAt: number }>();

// The counter and its end in one transaction, so a count can never be left without
// an end. SET NX starts the window once; later hits do not move it.
async function countWithEnd(redis: Redis, key: string, windowMs: number): Promise<number> {
  const [, count] = await redis.multi().set(key, 0, { nx: true, px: windowMs }).incr(key).exec<[unknown, number]>();
  return count;
}

// options.oneStep: use the transaction above. For a caller that promises how long
// the count is kept (the Monday answers, src/app/privacy/page.tsx).
export async function rateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  options: { oneStep?: boolean } = {}
): Promise<{ ok: boolean; remaining: number }> {
  const redis = getRedis();

  if (redis) {
    try {
      const redisKey = `rl:${key}`;
      const count = options.oneStep ? await countWithEnd(redis, redisKey, windowMs) : await redis.incr(redisKey);
      if (count === 1 && !options.oneStep) {
        await redis.pexpire(redisKey, windowMs);
      }
      if (count > maxRequests) {
        return { ok: false, remaining: 0 };
      }
      return { ok: true, remaining: maxRequests - count };
    } catch {
      // Fall through to local if Redis fails
    }
  }

  const now = Date.now();
  const entry = localHits.get(key);

  if (!entry || now > entry.resetAt) {
    localHits.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, remaining: maxRequests - 1 };
  }

  if (entry.count >= maxRequests) {
    return { ok: false, remaining: 0 };
  }

  entry.count++;
  return { ok: true, remaining: maxRequests - entry.count };
}

export function getClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  const real = request.headers.get("x-real-ip");
  if (real) return real;
  return "unknown";
}
