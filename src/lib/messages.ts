import { getRedis } from "./redis";
import { sameWallet } from "./public-id";
import type { Task } from "./types";

export type Message = {
  id: string;
  taskId: string;
  sender: "relay-bot" | string;
  text: string;
  timestamp: string;
  // The claim this message belongs to (FAVOUR14): a claim id, SHARED for a
  // message every helper may read, or absent on a message written before
  // claim ids existed.
  claimId?: string;
};

export { SHARED, claimTag, type ClaimTag } from "./claim-epoch";
import { SHARED, type ClaimTag } from "./claim-epoch";

const MSG_PREFIX = "msgs:";
const localCache = new Map<string, Message[]>();

export async function addMessage(taskId: string, sender: string, text: string, claim: ClaimTag): Promise<Message> {
  const msg: Message = {
    id: crypto.randomUUID(),
    taskId,
    sender,
    text,
    timestamp: new Date().toISOString(),
    ...(claim ? { claimId: claim } : {}),
  };

  const cached = localCache.get(taskId) || [];
  cached.push(msg);
  localCache.set(taskId, cached);

  const redis = getRedis();
  if (redis) {
    await redis.rpush(`${MSG_PREFIX}${taskId}`, JSON.stringify(msg)).catch(console.error);
  }

  return msg;
}

export async function getMessages(taskId: string): Promise<Message[]> {
  const redis = getRedis();
  if (!redis) return localCache.get(taskId) || [];

  try {
    const raw = await redis.lrange(`${MSG_PREFIX}${taskId}`, 0, -1);
    const messages: Message[] = raw.map((r) =>
      typeof r === "string" ? JSON.parse(r) : (r as Message)
    );
    localCache.set(taskId, messages);
    return messages;
  } catch (err) {
    console.error(`[Messages] Redis read failed for task ${taskId}:`, err);
    return localCache.get(taskId) || [];
  }
}


// ONE THREAD PER CLAIM (FAVOUR13 round 2 finding 5; FAVOUR14 findings 4
// and 5). A favour keeps one message list, and a favour that reopens takes a
// new helper. A helper reads only the messages of the claim they hold, by the
// claim id on each message, plus SHARED ones. A message with no claim id was
// written before ids existed; it is shown only to a helper who still holds a
// legacy claim (no id), from that claim's start. Write time is never used to
// decide who a tagged message belongs to. The poster reads the whole list:
// every message was to them.
export function scopeToClaim(messages: Message[], task: Pick<Task, "claimant" | "claimId" | "claimedAt">): Message[] {
  if (!task.claimant) return messages.filter((m) => m.claimId === SHARED);
  return messages.filter((m) => {
    if (m.claimId === SHARED) return true;
    if (m.claimId) return !!task.claimId && m.claimId === task.claimId;
    return !task.claimId && !!task.claimedAt && m.timestamp >= task.claimedAt;
  });
}

export async function threadFor(task: Pick<Task, "id" | "poster" | "claimant" | "claimId" | "claimedAt">, viewer: string | null): Promise<Message[]> {
  const messages = await getMessages(task.id);
  if (viewer && sameWallet(viewer, task.poster)) return messages;
  return scopeToClaim(messages, task);
}
