import { jsonSnapshot } from "./redis-snapshot";
import type { Task, TaskStatus, TaskCategory, TaskType, RewardType, AiFollowUp, RecurringConfig } from "./types";
import { getRedis } from "./redis";
import { completedClaimantsKey } from "./completions";
import { getAgent } from "./agents";
import { recordFundingReward } from "./proof-of-favour";
import { CUSTODY_RETIRED } from "./custody";
export type { Task, TaskStatus, TaskCategory };

const TASK_PREFIX = "task:";
const TASK_LIST_KEY = "task_ids";

async function persistTask(task: Task): Promise<void> {
  const redis = getRedis();
  if (!redis) throw new Error("Task storage is unavailable");
  await Promise.all([
    redis.set(`${TASK_PREFIX}${task.id}`, JSON.stringify(task)),
    // A per-person Welcome instance is indexed under its owner and never in the
    // shared list, so listTasks (the board, stats, the jury deck, the crons) can
    // not see one person's private copy or count it as open supply.
    task.welcomeFor
      ? redis.sadd(welcomeInstancesKey(task.welcomeFor), task.id)
      : redis.sadd(TASK_LIST_KEY, task.id),
  ]);
}

export function welcomeInstancesKey(wallet: string): string {
  return `welcome:instances:${wallet.toLowerCase()}`;
}

// Writes a Welcome instance row once. SET NX, so two requests for the same
// person and step cannot both create it; the loser reads the winner's row.
export async function createWelcomeInstanceRow(task: Task): Promise<Task | null> {
  const redis = getRedis();
  if (!redis || !task.welcomeFor || !task.welcomeSourceId) return null;
  const fresh = await redis.set(`${TASK_PREFIX}${task.id}`, JSON.stringify(task), { nx: true });
  if (fresh) await redis.sadd(welcomeInstancesKey(task.welcomeFor), task.id);
  return (await getTask(task.id)) ?? null;
}

export async function listWelcomeInstances(wallet: string): Promise<Task[]> {
  const redis = getRedis();
  if (!redis) return [];
  const ids = await redis.smembers(welcomeInstancesKey(wallet));
  const rows = await Promise.all(ids.map((id) => getTask(String(id))));
  const me = wallet.toLowerCase();
  return rows.filter((t): t is Task => !!t && t.welcomeFor === me);
}

// Saves a change to an instance row made by the Welcome review (a human verdict).
export async function saveWelcomeInstance(task: Task): Promise<void> {
  if (!task.welcomeFor) throw new Error("not a Welcome instance");
  await persistTask(task);
}

// Invariant 6 (one escrow funds one payout): an on-chain escrow id may back at
// most ONE task. Claim it atomically (SET NX) so a second task can never bind an
// escrow that is already funding another task — the cross-task escrow-drain
// vector where task B references task A's funded onChainId and settles against
// the live on-chain amount. Returns false if the escrow is already bound elsewhere.
const ONCHAIN_BIND_PREFIX = "escrow:bind:";

export async function claimOnChainId(onChainId: number, taskId: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return false; // No durable binding means funding must be refused.
  const key = `${ONCHAIN_BIND_PREFIX}${onChainId}`;
  const claimed = await redis.set(key, taskId, { nx: true });
  if (claimed) return true;
  // Already bound — allow only if it is THIS task re-binding the same escrow (idempotent).
  const owner = await redis.get(key);
  return owner === taskId;
}

function normalizeTask(task: Task): Task {
  if (task.agent === undefined) task.agent = null;
  if ((task as any).aiFollowUp === undefined) task.aiFollowUp = null;
  if ((task as any).recurring === undefined) task.recurring = null;
  if ((task as any).callbackUrl === undefined) task.callbackUrl = null;
  if ((task as any).onChainId === undefined) task.onChainId = null;
  if ((task as any).escrowTxHash === undefined) task.escrowTxHash = null;
  if ((task as any).claimCode === undefined) task.claimCode = null;
  if ((task as any).proofImages === undefined) {
    (task as any).proofImages = task.proofImageUrl ? [task.proofImageUrl] : null;
  }
  if ((task as any).claimantVerification === undefined) {
    (task as any).claimantVerification = null;
  }
  if ((task as any).taskType === undefined) {
    (task as any).taskType = "standard";
  }
  if ((task as any).rewardType === undefined) {
    (task as any).rewardType = (task as any).escrowTxHash ? "usdc" : "points";
  }
  if ((task as any).donOnChainId === undefined) {
    (task as any).donOnChainId = null;
  }
  if ((task as any).donStakeTxHash === undefined) {
    (task as any).donStakeTxHash = null;
  }
  if ((task as any).requiresClaim === undefined) {
    (task as any).requiresClaim = false;
  }
  if ((task as any).pendingRelease === undefined) {
    (task as any).pendingRelease = false;
  }
  if ((task as any).settlementTx === undefined) {
    (task as any).settlementTx = null;
  }
  if ((task as any).maxCompletions === undefined) {
    (task as any).maxCompletions = 1;
  }
  if ((task as any).escrowV2Address === undefined) {
    (task as any).escrowV2Address = null;
  }
  if ((task as any).escrowV2Version === undefined) {
    (task as any).escrowV2Version = null;
  }
  if ((task as any).escrowV2RefundTx === undefined) {
    (task as any).escrowV2RefundTx = null;
  }
  if ((task as any).completionCount === undefined) {
    (task as any).completionCount = 0;
  }
  return task;
}

export async function createTask(input: {
  poster: string;
  category?: TaskCategory;
  description: string;
  location: string;
  lat?: number | null;
  lng?: number | null;
  bountyUsdc: number;
  deadlineHours: number;
  agentId?: string | null;
  recurring?: { intervalHours: number; totalRuns: number; parentTaskId?: string } | null;
  callbackUrl?: string | null;
  onChainId?: number | null;
  escrowTxHash?: string | null;
  claimCode?: string | null;
  taskType?: TaskType;
  rewardType?: RewardType;
  donOnChainId?: number | null;
  requiresClaim?: boolean;
  maxCompletions?: number;
  campaignId?: string;
  companyCampaignId?: string;
}): Promise<Task> {
  const id = crypto.randomUUID();
  const agent = input.agentId ? getAgent(input.agentId) : null;
  const recurring: RecurringConfig | null = input.recurring
    ? {
        intervalHours: input.recurring.intervalHours,
        totalRuns: input.recurring.totalRuns,
        completedRuns: 0,
        parentTaskId: input.recurring.parentTaskId || null,
      }
    : null;
  // Invariant 6: if this task is funded, atomically claim the escrow so it can
  // never be bound to a second task. Fail closed (throw) before persisting.
  if (input.onChainId != null && !(await claimOnChainId(input.onChainId, id))) {
    throw new Error(`escrow ${input.onChainId} is already bound to another task`);
  }
  const task: Task = {
    id,
    poster: input.poster,
    claimant: null,
    category: input.category || "custom",
    ...(input.campaignId ? { campaignId: input.campaignId } : {}),
    ...(input.companyCampaignId ? { companyCampaignId: input.companyCampaignId } : {}),
    description: input.description,
    location: input.location,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
    bountyUsdc: input.bountyUsdc,
    deadline: new Date(Date.now() + input.deadlineHours * 3600_000).toISOString(),
    status: "open",
    proofImageUrl: null,
    proofImages: null,
    proofNote: null,
    verificationResult: null,
    attestationTxHash: null,
    agent,
    aiFollowUp: null,
    recurring,
    callbackUrl: input.callbackUrl ?? null,
    onChainId: input.onChainId ?? null,
    escrowTxHash: input.escrowTxHash ?? null,
    claimCode: input.claimCode ?? null,
    taskType: input.taskType || "standard",
    // Custody retired: an omitted rewardType used to default to "usdc", which
    // minted unfunded money favours promising a funding flow that no longer
    // exists. Points is the only honest default now.
    rewardType: input.rewardType || (CUSTODY_RETIRED ? "points" : "usdc"),
    donOnChainId: input.donOnChainId ?? null,
    donStakeTxHash: null,
    claimantVerification: null,
    requiresClaim: input.requiresClaim ?? false,
    pendingRelease: false,
    maxCompletions: input.maxCompletions ?? 1,
    completionCount: 0,
    createdAt: new Date().toISOString(),
  };
  await persistTask(task);
  return task;
}

export async function spawnRecurringTask(completedTask: Task): Promise<Task | null> {
  if (!completedTask.recurring) return null;
  const newCompletedRuns = completedTask.recurring.completedRuns + 1;

  completedTask.recurring.completedRuns = newCompletedRuns;
  await persistTask(completedTask);

  if (newCompletedRuns >= completedTask.recurring.totalRuns) return null;

  const next = await createTask({
    poster: completedTask.poster,
    category: completedTask.category,
    description: completedTask.description,
    location: completedTask.location,
    lat: completedTask.lat,
    lng: completedTask.lng,
    bountyUsdc: completedTask.bountyUsdc,
    deadlineHours: completedTask.recurring.intervalHours,
    agentId: completedTask.agent?.id || null,
    recurring: {
      intervalHours: completedTask.recurring.intervalHours,
      totalRuns: completedTask.recurring.totalRuns,
      parentTaskId: completedTask.recurring.parentTaskId || completedTask.id,
    },
  });

  next.recurring!.completedRuns = newCompletedRuns;
  await persistTask(next);
  return next;
}

export async function seedTask(task: Task): Promise<void> {
  // Invariant 6: a seeded task that carries an escrow must claim its onChainId
  // bind too — otherwise this path (though currently unused) would be a way to
  // persist a funded task with no bind, reopening the cross-task escrow-drain
  // that createTask/setOnChainId close. Fail closed if the escrow is bound elsewhere.
  if (task.onChainId != null && !(await claimOnChainId(task.onChainId, task.id))) {
    throw new Error(`escrow ${task.onChainId} is already bound to another task`);
  }
  await persistTask(task);
}

export async function hasAgentTasks(): Promise<boolean> {
  const tasks = await listTasks();
  return tasks.some(t => t.agent !== null && t.agent !== undefined);
}

export async function getTask(id: string): Promise<Task | undefined> {
  const redis = getRedis();
  if (!redis) return undefined;
  try {
    const raw = await redis.get(`${TASK_PREFIX}${id}`);
    if (!raw) return undefined;
    const task: Task = typeof raw === "string" ? JSON.parse(raw) : (raw as Task);
    return normalizeTask(task);
  } catch (err) {
    console.error(`[Store] Redis get failed for task ${id}:`, err);
    return undefined;
  }
}

export async function listTasks({ strict = false } = {}): Promise<Task[]> {
  const redis = getRedis();
  if (!redis) {
    if (strict) throw new Error("Task storage is unavailable");
    return [];
  }
  try {
    const ids = await redis.smembers(TASK_LIST_KEY);
    if (ids.length === 0) return [];

    const pipeline = redis.pipeline();
    for (const id of ids) {
      pipeline.get(`${TASK_PREFIX}${id}`);
    }
    const results = await pipeline.exec();

    const tasks: Task[] = [];
    for (const raw of results) {
      if (!raw) {
        if (strict) throw new Error("Indexed task is unavailable");
        continue;
      }
      const task: Task = typeof raw === "string" ? JSON.parse(raw) : (raw as Task);
      tasks.push(normalizeTask(task));
    }

    return tasks.sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  } catch (err) {
    console.error("[Store] Redis listTasks failed:", err);
    if (strict) throw err;
    return [];
  }
}

/** Expire only the lifecycle fields on the latest row, without replaying a cron snapshot. */
export async function expireOpenTask(task: Task, requireUnclaimed: boolean): Promise<boolean> {
  const redis = getRedis();
  if (!redis) throw new Error("Task storage is unavailable");
  const changed = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then return 0 end
     local row = cjson.decode(raw)
     if row.status ~= ARGV[1] or row.deadline ~= ARGV[2] then return 0 end
     if row.status ~= 'open' and row.status ~= 'claimed' then return 0 end
     if ARGV[3] == '1' and row.claimant and row.claimant ~= cjson.null then return 0 end
     row.status = 'expired'
     redis.call('SET', KEYS[1], cjson.encode(row))
     return 1`,
    [`${TASK_PREFIX}${task.id}`],
    [task.status, task.deadline, requireUnclaimed ? "1" : "0"]
  );
  return changed === 1;
}

export async function cancelTask(id: string, poster: string): Promise<Task | null> {
  const task = await getTask(id);
  if (!task) return null;
  // Only the poster can cancel
  if (task.poster !== poster) return null;
  // Can only cancel open or claimed tasks (not completed/expired/failed/cancelled)
  if (task.status !== "open" && task.status !== "claimed") return null;
  task.status = "cancelled";
  await persistTask(task);
  return task;
}

export async function claimTask(
  id: string,
  claimant: string,
  verificationLevel?: "orb" | "device" | "wallet" | null,
): Promise<Task | null> {
  const redis = getRedis();
  if (!redis) return null;

  const lockKey = `lock:claim:${id}`;
  const acquired = await redis.set(lockKey, "1", { nx: true, px: 10000 });
  if (!acquired) return null;

  try {
    const task = await getTask(id);
    if (!task || task.status !== "open") return null;
    if (task.poster === claimant) return null;
    // Reject if this claimant previously failed verification on this task
    const hasFailed = await redis.sismember(`failed_claimants:${id}`, claimant);
    if (hasFailed) return null;
    task.claimant = claimant;
    task.status = "claimed";
    task.claimantVerification = verificationLevel ?? null;
    await persistTask(task);
    return task;
  } finally {
    await redis.del(lockKey);
  }
}

function sameHolder(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

export async function submitProof(
  id: string,
  proofImageUrl: string | null,
  proofNote: string | null,
  proofImages?: string[] | null,
  submitter?: string | null,
  verificationLevel?: "orb" | "device" | "wallet" | null
): Promise<Task | null> {
  const redis = getRedis();
  // The same lock as claimTask (FAVOUR12 round 2, finding 1). Each writes the
  // whole row, so with two locks a claim could land between the read and the
  // write here, and a proof was stored under someone else's claim.
  const lockKey = `lock:claim:${id}`;
  if (redis) {
    const acquired = await redis.set(lockKey, "1", { nx: true, px: 30000 });
    if (!acquired) return null;
  }

  try {
    const task = await getTask(id);
    if (!task) return null;
    if (task.status !== "open" && task.status !== "claimed") return null;
    // A proof belongs to the person who holds the favour. If someone else claimed
    // it after the caller read it as open, refuse: on FavourPots the release pays
    // the stored claimant, so a proof saved under their claim paid them for this
    // person's work.
    if (task.status === "claimed" && submitter && !sameHolder(task.claimant, submitter)) return null;
    if (task.status === "open") {
      // An open task has no claimant yet. Proof may attach only if the submitter
      // is claiming it in the same step (verify-proof always passes a submitter;
      // the XMTP flow requires a prior CLAIM). Without one there is no claimant
      // to verify or pay, so reject rather than orphan the proof.
      if (!submitter) return null;
      task.claimant = submitter;
      task.status = "claimed";
      task.claimantVerification = verificationLevel ?? null;
    }
    task.proofSubmissionId = crypto.randomUUID();
    task.proofImageUrl = proofImageUrl;
    task.proofImages = proofImages && proofImages.length > 0 ? proofImages : proofImageUrl ? [proofImageUrl] : null;
    task.proofNote = proofNote;
    await persistTask(task);
    return task;
  } finally {
    if (redis) await redis.del(lockKey);
  }
}

// THE CHECK DID NOT RUN (2026-10-05). Called by verify-proof for a POINTS favour
// when the automatic check was unavailable or threw. A service failure is not a
// verdict, so none is stored. If the favour was open before this request, it goes
// back to open and the unchecked proof is dropped. If this person already held
// it, they keep it and only the stale verdict is removed, so the screen does not
// show an old "flagged" against a proof nothing looked at. Money favours are
// refused: an outage must never reopen or relabel a funded favour.
export async function releaseUncheckedProof(id: string, submitter: string | null | undefined, wasOpen: boolean): Promise<Task | null> {
  const task = await getTask(id);
  if (!task || task.status !== "claimed") return null;
  if (task.rewardType !== "points" || task.onChainId != null || !!task.escrowTxHash || task.donOnChainId != null || !!task.escrowV2Address) return null;
  if (!submitter || task.claimant?.toLowerCase() !== submitter.toLowerCase()) return null;
  if (wasOpen) {
    task.status = "open";
    task.claimant = null;
    task.claimantVerification = null;
    task.proofImageUrl = null;
    task.proofImages = null;
    task.proofNote = null;
  }
  task.verificationResult = null;
  task.aiFollowUp = null;
  await persistTask(task);
  return task;
}

// ONE ESCROW FUNDS ONE PAYOUT (invariant 6), enforced HERE (2026-10-05, finding B
// of the 01:00 review). A favour is a single payout when it takes one reply, OR
// when there is money anywhere on the record: a reward that is not points, an
// on-chain escrow id, an escrow hash, or a Double or Nothing stake.
//
// POST /api/tasks refuses a money favour with maxCompletions above 1, and until
// now that refusal was the only thing between the reopen path and money. The
// seed route, a script or a hand edit can still write such a record. If one
// passes, reopening it would put a favour back on the board that still shows as
// funded after its single escrow was released, with the first person's proof and
// claimant wiped from the record the settlement and reconcile paths read. So a
// money favour is completed by its first accepted proof, on every pass path,
// whatever maxCompletions says, and keeps its claimant and proof.
export function isSinglePayout(
  task: Pick<Task, "maxCompletions" | "rewardType" | "onChainId" | "escrowTxHash" | "taskType" | "donOnChainId">,
): boolean {
  if (Math.max(1, task.maxCompletions ?? 1) <= 1) return true;
  if (task.rewardType !== "points") return true;
  if (task.onChainId != null || !!task.escrowTxHash) return true;
  return task.taskType === "double-or-nothing" || task.donOnChainId != null;
}

export async function completeTask(
  id: string,
  result: { verdict: "pass" | "flag" | "fail"; reasoning: string; confidence: number },
  // verify-proof passes the proof it checked. The verdict applies only if that
  // proof, by that person, is still the one on a claimed favour.
  checked?: { claimant: string; proofSubmissionId: string },
): Promise<Task | null> {
  const task = await getTask(id);
  if (!task) return null;
  if (checked && (task.status !== "claimed" || !sameHolder(task.claimant, checked.claimant) || task.proofSubmissionId !== checked.proofSubmissionId)) return null;
  task.verificationResult = result;
  if (result.verdict === "pass") {
    task.completionCount = (task.completionCount || 0) + 1;
    if (!isSinglePayout(task) && task.completionCount < task.maxCompletions) {
      task.status = "open";
      task.claimant = null;
      task.claimantVerification = null;
      task.proofImageUrl = null;
      task.proofImages = null;
      task.proofNote = null;
      task.verificationResult = null;
    } else {
      task.status = "completed";
    }
  } else if (result.verdict === "fail" && boundEscrowHeld(task)) {
    keepBoundClaimant(task);
  } else if (result.verdict === "fail") {
    // Track the failed claimant before clearing
    const redis = getRedis();
    if (redis && task.claimant) {
      await redis.sadd(`failed_claimants:${id}`, task.claimant);
    }
    task.status = "open";
    task.claimant = null;
    task.claimantVerification = null;
    task.proofImageUrl = null;
    task.proofImages = null;
    task.proofNote = null;
    task.verificationResult = null;
  }
  await persistTask(task);
  return task;
}

// A funded V2_1 escrow pays only the wallet bound at fund time. Reopening it
// let a second helper do the work while the release could pay only the first
// (FAVOUR11 cold review, finding 1). So every "not accepted" path (a failed
// check, a failed follow-up, a poster or mediator decline) keeps the bound
// claimant and clears the proof, and they may try again. The poster's refund
// after the deadline is unchanged (FAVOUR12 round 2, finding 2).
function keepBoundClaimant(task: Task): void {
  task.status = "claimed";
  task.proofImageUrl = null;
  task.proofImages = null;
  task.proofNote = null;
  task.verificationResult = null;
}

// A usdc-v2 favour funded on a bound-recipient rail (versions 2 and 3, the same
// set as isLegacyEscrowVersion in escrow-v2.ts, inlined to keep chain code out of
// the store), and neither released nor refunded.
function boundEscrowHeld(task: Task): boolean {
  return task.rewardType === "usdc-v2" && !!task.escrowTxHash && !!task.escrowV2Address &&
    (task.escrowV2Version === 2 || task.escrowV2Version === 3) &&
    !task.settlementTx && !task.escrowV2RefundTx && !!task.claimant;
}

// Settlement state helpers. A funded "pass" is marked settlement-pending until
// the USDC payout forward is confirmed on-chain; only then is it marked settled.
// This keeps a verified-but-unpaid task from reading as fully paid, and lets the
// reconciliation cron find and retry it. See src/lib/escrow.ts (releaseEscrow).
export async function markSettlementPending(id: string): Promise<Task | null> {
  const task = await getTask(id);
  if (!task) return null;
  task.pendingRelease = true;
  task.settlementTx = null;
  await persistTask(task);
  return task;
}

export async function markSettled(id: string, forwardTx: string): Promise<Task | null> {
  const task = await getTask(id);
  if (!task) return null;
  task.pendingRelease = false;
  task.settlementTx = forwardTx;
  await persistTask(task);
  // Funder earns points on the CONFIRMED settlement (money actually moved to the
  // runner) — the farm-proof point to reward funding. Idempotent; never on refund.
  await recordFundingReward(task).catch(() => {});
  return task;
}

// ---------------------------------------------------------------------------
// FavourEscrowV2 transitions. Every one of these is called ONLY after the
// server verified the corresponding on-chain state / receipt (see
// /api/escrow-v2) — the client's word is never sufficient. Each pins or
// respects the contract address the task was funded on.
// ---------------------------------------------------------------------------

export async function markEscrowV2Funded(
  id: string,
  info: { contractAddress: string; version: number; fundTxHash: string }
): Promise<Task | null> {
  const task = await getTask(id);
  if (!task || task.rewardType !== "usdc-v2") return null;
  // Idempotent: a second verified fund report for the same task changes nothing.
  if (task.escrowTxHash && task.escrowV2Address) return task;
  task.escrowTxHash = info.fundTxHash;
  task.escrowV2Address = info.contractAddress;
  task.escrowV2Version = info.version;
  await persistTask(task);
  return task;
}

export async function markEscrowV2Settled(
  task: Task,
  releaseTxHash: string,
  paidUsdc: number
): Promise<Task | null> {
  const redis = getRedis();
  if (!redis) throw new Error("Task storage is unavailable");
  if (!task.claimant || !task.escrowV2Address || task.escrowV2Version == null) return null;
  const changed = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then return 0 end
     local row = cjson.decode(raw)
     local function present(v) return v and v ~= cjson.null end
     if row.rewardType ~= 'usdc-v2' or present(row.settlementTx) or present(row.escrowV2RefundTx) then return 0 end
     if row.claimant ~= ARGV[1] or row.escrowV2Address ~= ARGV[2] or tostring(row.escrowV2Version) ~= ARGV[3] then return 0 end
     if row.bountyUsdc ~= tonumber(ARGV[4]) then return 0 end
     row.status = 'completed'
     row.pendingRelease = false
     row.settlementTx = ARGV[5]
     row.escrowV2PaidUsdc = tonumber(ARGV[6])
     row.completionCount = math.max(row.completionCount or 0, 1)
     redis.call('SET', KEYS[1], cjson.encode(row))
     return 1`,
    [`${TASK_PREFIX}${task.id}`],
    [task.claimant, task.escrowV2Address, String(task.escrowV2Version), String(task.bountyUsdc), releaseTxHash, String(paidUsdc)]
  );
  if (changed !== 1) return null;
  const updated = await getTask(task.id);
  if (!updated) return null;
  await recordFundingReward(updated).catch(() => {});
  return updated;
}

export async function markEscrowV2Refunded(
  task: Task,
  refundTxHash: string
): Promise<boolean> {
  const redis = getRedis();
  if (!redis || !task.escrowV2Address || task.escrowV2Version == null || !task.escrowTxHash) return false;
  const changed = await redis.eval(
    `local raw = redis.call('GET', KEYS[1])
     if not raw then return 0 end
     local row = cjson.decode(raw)
     local function present(v) return v and v ~= cjson.null end
     if row.rewardType ~= 'usdc-v2' or present(row.settlementTx) or present(row.escrowV2RefundTx) then return 0 end
     if row.escrowV2Address ~= ARGV[1] or tostring(row.escrowV2Version) ~= ARGV[2] or row.escrowTxHash ~= ARGV[3] then return 0 end
     row.escrowV2RefundTx = ARGV[4]
     row.pendingRelease = false
     if row.status ~= 'completed' then row.status = 'expired' end
     redis.call('SET', KEYS[1], cjson.encode(row))
     return 1`,
    [`${TASK_PREFIX}${task.id}`],
    [task.escrowV2Address, String(task.escrowV2Version), task.escrowTxHash, refundTxHash]
  );
  return changed === 1;
}

// Write one field set onto the row as it is NOW, never onto an older copy
// (FAVOUR12 round 2, finding 4). PATCH used to write back the whole task it read
// before its auth and agent lookup, so a funding, release or refund recorded in
// between was erased. Compare-and-set on the hash of the stored bytes, retried.
export const TASK_CAS = `-- favour:task-cas
local raw = redis.call('GET', KEYS[1])
if not raw then return 'missing' end
if redis.sha1hex(raw) ~= ARGV[1] then return 'changed' end
redis.call('SET', KEYS[1], ARGV[2])
return 'ok'`;

export async function setTaskAgent(id: string, agent: Task["agent"]): Promise<Task | null> {
  const redis = getRedis();
  if (!redis) throw new Error("Task storage is unavailable");
  const key = `${TASK_PREFIX}${id}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const snap = await jsonSnapshot<Task>(key);
    if (!snap.value) return null;
    const next = { ...snap.value, agent };
    const done = await redis.eval(TASK_CAS, [key], [snap.hash, JSON.stringify(next)]);
    if (done === "ok") return next;
    if (done === "missing") return null;
  }
  throw new Error("The favour kept changing. Agent not saved.");
}

// Links an existing task to a campaign (admin backfill for tasks created before
// campaign linking existed). Pass null to unlink.
export async function setTaskCampaign(id: string, campaignId: string | null): Promise<Task | null> {
  const task = await getTask(id);
  if (!task) return null;
  if (campaignId) {
    task.campaignId = campaignId;
  } else {
    delete task.campaignId;
  }
  await persistTask(task);
  return task;
}

export async function setOnChainId(id: string, onChainId: number, escrowTxHash: string): Promise<Task | null> {
  const task = await getTask(id);
  if (!task) return null;
  // Invariant 6: refuse to bind an escrow that already funds another task.
  if (!(await claimOnChainId(onChainId, id))) {
    throw new Error(`escrow ${onChainId} is already bound to another task`);
  }
  task.onChainId = onChainId;
  task.escrowTxHash = escrowTxHash;
  await persistTask(task);
  return task;
}

export async function setDonStakeTxHash(id: string, txHash: string): Promise<Task | null> {
  const task = await getTask(id);
  if (!task) return null;
  task.donStakeTxHash = txHash;
  await persistTask(task);
  return task;
}

export async function setAttestationHash(id: string, txHash: string): Promise<Task | null> {
  const task = await getTask(id);
  if (!task) return null;
  task.attestationTxHash = txHash;
  await persistTask(task);
  return task;
}

// A LATE PASS (2026-10-04): a flagged proof accepted after the first check, by a
// follow-up answer, the poster, or dispute mediation.
//
// Both late paths used to set status "completed" whatever maxCompletions was, and
// never counted the reply. So one late pass closed a 500 or 1000 reply favour for
// good. Seen live on 4 Oct: task 3580445b ("Say It Out Loud") completed at 25 of
// 500, and 4 welcome campaign favours with a follow-up pending.
//
// A multi-reply POINTS favour now follows completeTask: count the reply, take this
// person's slot in the completer set so they cannot pass it twice (the same set
// verify-proof checks), and reopen while slots remain. A single-reply favour is
// unchanged. A money favour never reaches the reopen branch: isSinglePayout
// refuses it here, by rule and no longer by the coincidence that every funded
// favour happens to be single-reply.
async function settleLatePass(task: Task): Promise<void> {
  const max = Math.max(1, task.maxCompletions ?? 1);
  if (isSinglePayout(task)) {
    task.status = "completed";
    return;
  }
  task.completionCount = (task.completionCount || 0) + 1;
  const redis = getRedis();
  if (redis && task.claimant) {
    await redis.sadd(completedClaimantsKey(task.id), task.claimant.toLowerCase());
  }
  if (task.completionCount >= max) {
    task.status = "completed";
    return;
  }
  task.status = "open";
  task.claimant = null;
  task.claimantVerification = null;
  task.proofImageUrl = null;
  task.proofImages = null;
  task.proofNote = null;
  task.verificationResult = null;
  task.aiFollowUp = null;
}

export async function posterConfirm(id: string, approved: boolean): Promise<Task | null> {
  const task = await getTask(id);
  if (!task || task.companyCampaignId || task.verificationResult?.verdict !== "flag") return null;

  // A flag can be decided once (2026-10-05). A single-reply favour keeps its
  // "flag" verdict after an approval, so a second approval used to pass the check
  // above and credit the person again. A flagged proof is always on a claimed task.
  if (task.status !== "claimed") return null;

  if (approved) {
    await settleLatePass(task);
  } else if (boundEscrowHeld(task)) {
    keepBoundClaimant(task);
  } else {
    task.status = "open";
    task.claimant = null;
    task.claimantVerification = null;
    task.proofImageUrl = null;
    task.proofImages = null;
    task.proofNote = null;
    task.verificationResult = null;
  }
  task.aiFollowUp = null;
  await persistTask(task);
  return task;
}

export async function setFollowUp(id: string, question: string, confidence: number): Promise<Task | null> {
  const task = await getTask(id);
  if (!task) return null;
  task.aiFollowUp = { question, status: "pending", initialConfidence: confidence };
  await persistTask(task);
  return task;
}

export async function resolveFollowUp(
  id: string,
  result: { verdict: "pass" | "flag" | "fail"; reasoning: string; confidence: number }
): Promise<Task | null> {
  const task = await getTask(id);
  if (!task) return null;
  // A follow-up verdict applies only to a favour that is still claimed (2026-10-05).
  // The expiry cron and a cancel change the status and leave the follow-up pending.
  // Without this check a late answer turned an expired or cancelled favour into
  // "completed" (or reopened it), and the route then credited the person and tried
  // to release an escrow the cron may already have refunded.
  if (task.status !== "claimed") return null;
  task.aiFollowUp = task.aiFollowUp ? { ...task.aiFollowUp, status: "resolved" } : null;
  task.verificationResult = result;
  if (result.verdict === "pass") {
    await settleLatePass(task);
  } else if (result.verdict === "fail" && boundEscrowHeld(task)) {
    keepBoundClaimant(task);
  } else if (result.verdict === "fail") {
    task.status = "open";
    task.claimant = null;
    task.claimantVerification = null;
    task.proofImageUrl = null;
    task.proofImages = null;
    task.proofNote = null;
  }
  await persistTask(task);
  return task;
}
