import { getRedis } from "./redis";
import { sameWallet } from "./public-id";
import type { Task } from "./types";

export type Message = {
  id: string;
  taskId: string;
  sender: "relay-bot" | string;
  text: string;
  timestamp: string;
};

const MSG_PREFIX = "msgs:";
const localCache = new Map<string, Message[]>();

export async function addMessage(taskId: string, sender: string, text: string): Promise<Message> {
  const msg: Message = {
    id: crypto.randomUUID(),
    taskId,
    sender,
    text,
    timestamp: new Date().toISOString(),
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


// ONE THREAD PER CLAIM (FAVOUR13, round 2 finding 5). A favour keeps one
// message list, and a favour that reopens takes a new helper, who then read
// the earlier helper's chat and the proof notes the bot echoes. The thread a
// claimant reads, and the one the AI mediates, starts when the current claim
// did. The poster still reads the whole list: every message was to them.
// A row claimed before claimedAt existed has no start, so it is unchanged.
export function scopeToClaim(messages: Message[], task: Pick<Task, "claimedAt">): Message[] {
  const from = task.claimedAt;
  return from ? messages.filter((m) => m.timestamp >= from) : messages;
}

export async function threadFor(task: Pick<Task, "id" | "poster" | "claimedAt">, viewer: string | null): Promise<Message[]> {
  const messages = await getMessages(task.id);
  if (viewer && sameWallet(viewer, task.poster)) return messages;
  return scopeToClaim(messages, task);
}
