import { getRedis } from "./redis";
import { listTasks } from "./store";
import type { Task } from "./types";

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

// One write commits the owner's capacity and all the pinned funding targets.
const RESERVE_FUNDING = `
  local active = cjson.decode(redis.call("GET", KEYS[1]) or "{}")
  local known = cjson.decode(ARGV[1])
  local target = cjson.decode(ARGV[2])
  for key, state in pairs(known) do
    if state == "terminal" then
      active[key] = nil
    elseif state == "funded" or redis.call("EXISTS", key) == 1 then
      active[key] = true
    end
  end
  local writes = {}
  for i = 2, #KEYS do
    local key = KEYS[i]
    local raw = redis.call("GET", key)
    if raw then
      local pinned = cjson.decode(raw)
      if pinned.version ~= target.version or string.lower(pinned.address) ~= string.lower(target.address) then
        return "conflict"
      end
    else
      table.insert(writes, key)
      table.insert(writes, ARGV[2])
    end
    active[key] = true
  end
  local limit = tonumber(ARGV[3])
  local count = 0
  for _ in pairs(active) do count = count + 1 end
  if limit and count > limit then return "cap" end
  table.insert(writes, KEYS[1])
  table.insert(writes, cjson.encode(active))
  redis.call("MSET", unpack(writes))
  return "ok"
`;

export async function reserveEscrowFundingTargets(
  owner: string,
  taskIds: string[],
  target: FundingTarget,
  maxOutstanding: number,
  knownTasks?: Task[],
): Promise<"ok" | "cap" | "conflict"> {
  const redis = getRedis();
  if (!redis) throw new Error("Funding intent storage unavailable");
  const normalizedOwner = owner.toLowerCase();
  const tasks = knownTasks ?? (Number.isFinite(maxOutstanding) ? await listTasks({ strict: true }) : []);
  const known: Record<string, "terminal" | "funded" | "open"> = {};
  for (const task of tasks) {
    if (task.rewardType !== "usdc-v2" || task.poster.toLowerCase() !== normalizedOwner) continue;
    known[intentKey(task.id)] = task.settlementTx || task.escrowV2RefundTx
      ? "terminal"
      : task.escrowTxHash ? "funded" : "open";
  }
  // An issued wallet payload may still fund. Keep its capacity until a
  // confirmed terminal task record proves the slot can no longer be funded.
  const result = await redis.eval(RESERVE_FUNDING,
    [`escrow-funding-owner:${normalizedOwner}`, ...taskIds.map(intentKey)],
    [JSON.stringify(known), JSON.stringify(target), Number.isFinite(maxOutstanding) ? maxOutstanding : ""]);
  if (result !== "ok" && result !== "cap" && result !== "conflict") throw new Error("Funding reservation failed");
  return result;
}
