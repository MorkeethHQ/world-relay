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
// claim id on each message, plus SHARED ones. Write time is never used.
// A message with no claim id was written before ids existed, or on a claim
// made before them (a legacy claim, no id). Only a helper on a legacy claim
// reads those: the thread they could read before this change, and their new
// replies. Every claim made after this change has an id and never reads them.
// A legacy claim cannot follow another claim, so no later helper reads it.
// The poster reads the whole list: every message was to them.
export function scopeToClaim(messages: Message[], task: Pick<Task, "claimant" | "claimId">): Message[] {
  if (!task.claimant) return messages.filter((m) => m.claimId === SHARED);
  return messages.filter((m) => {
    if (m.claimId === SHARED) return true;
    if (m.claimId) return !!task.claimId && m.claimId === task.claimId;
    return !task.claimId;
  });
}

export async function threadFor(task: Pick<Task, "id" | "poster" | "claimant" | "claimId">, viewer: string | null): Promise<Message[]> {
  const messages = await getMessages(task.id);
  if (viewer && sameWallet(viewer, task.poster)) return messages;
  return scopeToClaim(messages, task);
}
