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
  followUpProofId?: string;
};

export { SHARED, claimTag, type ClaimTag } from "./claim-epoch";
import { SHARED, claimTag, type ClaimTag } from "./claim-epoch";

const MSG_PREFIX = "msgs:";
const localCache = new Map<string, Message[]>();

export async function addMessage(taskId: string, sender: string, text: string, claim: ClaimTag, followUpProofId?: string): Promise<Message> {
  const msg: Message = {
    id: crypto.randomUUID(),
    taskId,
    sender,
    text,
    timestamp: new Date().toISOString(),
    ...(claim ? { claimId: claim } : {}),
    ...(followUpProofId ? { followUpProofId } : {}),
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


// Untagged messages may belong to any past holder. Only the poster sees them.
export function scopeToClaim(messages: Message[], task: Pick<Task, "claimant" | "claimId">): Message[] {
  const claim = claimTag(task);
  return messages.filter((m) => m.claimId === SHARED || m.claimId === claim);
}

export async function threadFor(task: Pick<Task, "id" | "poster" | "claimant" | "claimId">, viewer: string | null): Promise<Message[]> {
  const messages = await getMessages(task.id);
  if (viewer && sameWallet(viewer, task.poster)) return messages;
  return scopeToClaim(messages, task);
}
