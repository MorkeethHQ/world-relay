import { jsonSnapshot } from "./redis-snapshot";
import type { Task, TaskStatus, TaskCategory, TaskType, RewardType, AiFollowUp, RecurringConfig } from "./types";
import { getRedis } from "./redis";
import { completedClaimantsKey } from "./completions";
import { getAgent } from "./agents";
import { recordFundingReward } from "./proof-of-favour";
import { CUSTODY_RETIRED } from "./custody";
import { decidedFrom, hasAcceptedProof, hasPaymentApproval, hasEscrowBinding, boundEscrowOpen, type DecidedProof } from "./claim-epoch";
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

// EVERY CHANGE TO A STORED TASK GOES THROUGH HERE (FAVOUR13, 8 Dec 2026).
// A transition used to read the row, decide, and SET the whole row back. Any
// write in between (a release, a refund, a claim, a reject) was erased, and a
// guard checked on the read was no longer true at the write (FAVOUR12 rounds 2
// and 3, findings 1 to 4). Now the row is read with the hash of its stored
// bytes, `apply` checks its guards and changes the copy, and the copy is written
// only if the stored bytes are still the ones read. If they changed, the row is
// read again and the guards run again on the new row. `apply` must only read
// from storage; anything it wants written elsewhere goes in `after`, which runs
// once, after the commit.
type Applied = boolean | { after: () => Promise<unknown> };
async function mutateTask(id: string, apply: (task: Task) => Applied | Promise<Applied>): Promise<Task | null> {
  const redis = getRedis();
  if (!redis) return null;
  const key = `${TASK_PREFIX}${id}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    let snap: { value: Task | null; hash: string };
    try {
      snap = await jsonSnapshot<Task>(key);
    } catch (err) {
      console.error(`[Store] Redis read failed for task ${id}:`, err);
      return null;
    }
    if (!snap.value) return null;
    const task = normalizeTask(snap.value);
    const applied = await apply(task);
    if (!applied) return null;
    const done = await redis.eval(TASK_CAS, [key], [snap.hash, JSON.stringify(task)]);
    if (done === "missing") return null;
    if (done !== "ok") continue;
    if (typeof applied === "object") await applied.after();
    return task;
  }
  throw new Error(`Task ${id} kept changing. Nothing was saved.`);
}

export const TASK_CAS = `-- favour:task-cas
local raw = redis.call('GET', KEYS[1])
if not raw then return 'missing' end
if redis.sha1hex(raw) ~= ARGV[1] then return 'changed' end
redis.call('SET', KEYS[1], ARGV[2])
return 'ok'`;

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
    firstClaimAvailable: input.rewardType === "usdc-v2" ? true : undefined,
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
  // Only the run count, onto the row as it is now.
  const counted = await mutateTask(completedTask.id, (task) => {
    if (!task.recurring) return false;
    task.recurring.completedRuns += 1;
    return true;
  });
  if (!counted?.recurring) return null;
  const newCompletedRuns = counted.recurring.completedRuns;
  completedTask.recurring.completedRuns = newCompletedRuns;

  if (newCompletedRuns >= counted.recurring.totalRuns) return null;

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
  return mutateTask(id, (task) => {
    // Only the poster can cancel
    if (task.poster !== poster) return false;
    // Can only cancel open or claimed tasks (not completed/expired/failed/cancelled)
    if (task.status !== "open" && task.status !== "claimed") return false;
    task.status = "cancelled";
    return true;
  });
}

type ClaimFunding = Pick<Task, "rewardType" | "escrowV2Address" | "escrowV2Version" | "escrowTxHash" | "bountyUsdc">;

function sameClaimFunding(row: Task, observed?: ClaimFunding): boolean {
  if (!observed || (row.rewardType !== "usdc-v2" && observed.rewardType !== "usdc-v2")) return true;
  return row.rewardType === observed.rewardType && sameEscrowFunding(row, observed);
}

export async function claimTask(
  id: string,
  claimant: string,
  verificationLevel?: "orb" | "device" | "wallet" | null,
  // The wallet a bound v2/v3 escrow on this row pays, read from the chain by
  // the caller. Without it a funded bound row refuses every claim.
  opts?: { boundPayee?: string | null; funding?: ClaimFunding },
): Promise<Task | null> {
  const redis = getRedis();
  if (!redis) return null;

  const lockKey = `lock:claim:${id}`;
  const acquired = await redis.set(lockKey, "1", { nx: true, px: 10000 });
  if (!acquired) return null;

  try {
    return await mutateTask(id, async (task) => {
      if (task.status !== "open" || task.hiddenAt) return false;
      if (task.poster === claimant) return false;
      // Reject if this claimant previously failed verification on this task
      if (await redis.sismember(`failed_claimants:${id}`, claimant)) return false;
      if (!sameClaimFunding(task, opts?.funding) || !canPayClaimant(task, claimant, opts?.boundPayee)) return false;
      startClaim(task, claimant, verificationLevel);
      return true;
    });
  } finally {
    await redis.del(lockKey);
  }
}

function sameHolder(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

// A new claim: a new claim id. Everything an earlier claim left on the row
// (a proof id, a follow-up, a prepared payment) is not carried over.
function startClaim(task: Task, claimant: string, verificationLevel?: "orb" | "device" | "wallet" | null): void {
  if (task.rewardType === "usdc-v2") task.firstClaimAvailable = false;
  task.claimant = claimant;
  task.status = "claimed";
  task.claimantVerification = verificationLevel ?? null;
  task.claimedAt = new Date().toISOString();
  task.claimId = crypto.randomUUID();
  task.proofSubmissionId = undefined;
  task.aiFollowUp = null;
  task.paymentClaim = null;
}

// The favour goes back on the board with nobody holding it. The claim ends.
function endClaim(task: Task): void {
  task.status = "open";
  task.claimant = null;
  task.claimantVerification = null;
  task.proofImageUrl = null;
  task.proofImages = null;
  task.proofNote = null;
  task.verificationResult = null;
  task.aiFollowUp = null;
  task.proofSubmissionId = undefined;
  task.claimId = null;
  task.paymentClaim = null;
}

// A funded v2/v3 escrow pays the wallet bound at fund time and nobody else.
// A row reopened by older code (before 58a1561) can sit open with that money
// on it. A claim is allowed only by the wallet the contract pays, as read from
// the chain by the caller (FAVOUR13 review, finding 3). boundEscrowOpen is in
// lib/claim-epoch.ts.
function canPayClaimant(task: Task, claimant: string, boundPayee: string | null | undefined): boolean {
  if (task.rewardType !== "usdc-v2") return true;
  if (task.escrowV2RefundTx || task.settlementTx || (task.escrowTxHash && !hasEscrowBinding(task))) return false;
  if (boundEscrowOpen(task)) return sameHolder(claimant, boundPayee);
  if (task.claimant) return true;
  // Old rows may have lost both the first helper and the funding fields.
  // Empty fields alone cannot establish that the favour was never held.
  if (task.firstClaimAvailable == null) return false;
  if (task.escrowV2Version === 4 && task.escrowTxHash) return task.firstClaimAvailable && !task.claimedAt;
  return true;
}

export async function submitProof(
  id: string,
  proofImageUrl: string | null,
  proofNote: string | null,
  proofImages?: string[] | null,
  submitter?: string | null,
  verificationLevel?: "orb" | "device" | "wallet" | null,
  opts?: {
    boundPayee?: string | null;
    claimId?: string | null;
    status?: Task["status"];
    previousProof?: DecidedProof & { resetId?: string };
    funding?: ClaimFunding;
  },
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
    return await mutateTask(id, (task) => {
      if (task.status !== "open" && task.status !== "claimed") return false;
      // A proof belongs to the person who holds the favour. If someone else claimed
      // it after the caller read it as open, refuse: on FavourPots the release pays
      // the stored claimant, so a proof saved under their claim paid them for this
      // person's work.
      if (task.status === "claimed" && submitter && !sameHolder(task.claimant, submitter)) return false;
      if (opts?.status !== undefined && task.status !== opts.status) return false;
      if (opts?.claimId !== undefined && (task.claimId ?? null) !== opts.claimId) return false;
      const previous = opts?.previousProof;
      if (previous && ((task.proofSubmissionId ?? null) !== previous.proofSubmissionId ||
          task.proofResetId !== previous.resetId || task.claimant?.toLowerCase() !== previous.claimant?.toLowerCase())) return false;
      if (task.hiddenAt && !sameHolder(task.claimant, submitter)) return false;
      if (!sameClaimFunding(task, opts?.funding) || !canPayClaimant(task, submitter ?? "", opts?.boundPayee)) return false;
      if (task.status === "open") {
        // An open task has no claimant yet. Proof may attach only if the submitter
        // is claiming it in the same step (verify-proof always passes a submitter;
        // the XMTP flow requires a prior CLAIM). Without one there is no claimant
        // to verify or pay, so reject rather than orphan the proof.
        if (!submitter) return false;
        startClaim(task, submitter, verificationLevel);
      }
      // A new proof starts with no verdict and no follow-up: the old flag and
      // question were about the previous proof (FAVOUR13 round 2, finding 4).
      task.verificationResult = null;
      task.aiFollowUp = null;
      task.proofSubmissionId = crypto.randomUUID();
      task.proofImageUrl = proofImageUrl;
      task.proofImages = proofImages && proofImages.length > 0 ? proofImages : proofImageUrl ? [proofImageUrl] : null;
      task.proofNote = proofNote;
      return true;
    });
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
export async function releaseUncheckedProof(id: string, wasOpen: boolean, checked: DecidedProof): Promise<Task | null> {
  return mutateTask(id, (task) => {
    if (task.status !== "claimed") return false;
    if (task.rewardType !== "points" || task.onChainId != null || !!task.escrowTxHash || task.donOnChainId != null || !!task.escrowV2Address) return false;
    if (!sameProof(task, checked)) return false;
    if (wasOpen) {
      endClaim(task);
      return true;
    }
    task.verificationResult = null;
    task.aiFollowUp = null;
    return true;
  });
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
  checked: DecidedProof,
): Promise<Task | null> {
  return mutateTask(id, (task) => {
    if (task.status !== "claimed" || !sameProof(task, checked)) return false;
    task.verificationResult = result;
    if (result.verdict === "pass") {
      task.completionCount = (task.completionCount || 0) + 1;
      if (!isSinglePayout(task) && task.completionCount < task.maxCompletions) {
        endClaim(task);
      } else {
        task.status = "completed";
        if (task.rewardType === "usdc-v2" && task.escrowTxHash && !task.settlementTx && !task.escrowV2RefundTx) task.pendingRelease = true;
      }
    } else if (result.verdict === "fail" && claimLocked(task)) {
      keepBoundClaimant(task);
    } else if (result.verdict === "fail") {
      // Track the failed claimant before clearing (written after the commit)
      const failed = task.claimant;
      endClaim(task);
      // Written after the commit. A failure here only lets this person try again,
      // so it is logged and never turns a stored verdict into an error.
      if (failed) return { after: () => getRedis()!.sadd(`failed_claimants:${id}`, failed).catch((err) => console.error(`[Store] failed claimant not recorded on ${id}:`, err)) };
    }
    return true;
  });
}

// A funded V2_1 escrow pays only the wallet bound at fund time. Reopening it
// let a second helper do the work while the release could pay only the first
// (FAVOUR11 cold review, finding 1). So every "not accepted" path (a failed
// check, a failed follow-up, a poster or mediator decline) keeps the bound
// claimant and clears the proof, and they may try again. The poster's refund
// after the deadline is unchanged (FAVOUR12 round 2, finding 2).
// The declined proof's id goes too (FAVOUR13 review, finding 1): an in-flight
// follow-up or decision names that id, and must find nothing to act on.
function keepBoundClaimant(task: Task): void {
  task.proofResetId = crypto.randomUUID();
  task.status = "claimed";
  task.proofImageUrl = null;
  task.proofImages = null;
  task.proofNote = null;
  task.verificationResult = null;
  task.aiFollowUp = null;
  task.proofSubmissionId = undefined;
}

// The helper cannot be replaced: a bound escrow pays only them, or the poster
// started a FavourPots payment to them for this claim (finding 2).
function claimLocked(task: Task): boolean {
  return (!!task.claimant && isFundedClaim(task)) || paymentStarted(task);
}
// The lock does not expire. A prepared payload can be signed at any later
// time and the contract pays the wallet in it, so a lock that lapsed would let
// the favour pass to someone the payment does not name (FAVOUR13 finding 2).
// A poster who prepares and never signs keeps that helper, as with a bound
// escrow: they pay, or take the refund after the deadline.
function paymentStarted(task: Task): boolean {
  const p = task.paymentClaim;
  return !!p && sameHolder(p.recipient, task.claimant) && (p.claimId ?? null) === (task.claimId ?? null) &&
    !task.settlementTx && !task.escrowV2RefundTx;
}

function isFundedClaim(task: Task): boolean {
  return (!!task.escrowTxHash || task.onChainId != null) && !task.settlementTx && !task.escrowV2RefundTx;
}

// Settlement state helpers. A funded "pass" is marked settlement-pending until
// the USDC payout forward is confirmed on-chain; only then is it marked settled.
// This keeps a verified-but-unpaid task from reading as fully paid, and lets the
// reconciliation cron find and retry it. See src/lib/escrow.ts (releaseEscrow).
export async function markSettlementPending(id: string): Promise<Task | null> {
  return mutateTask(id, (task) => {
    // Never over a payout or refund already recorded: that would erase it.
    if (task.settlementTx || task.escrowV2RefundTx) return false;
    task.pendingRelease = true;
    task.settlementTx = null;
    return true;
  });
}

export async function markSettled(id: string, forwardTx: string): Promise<Task | null> {
  const task = await mutateTask(id, (row) => {
    row.pendingRelease = false;
    row.settlementTx = forwardTx;
    return true;
  });
  if (!task) return null;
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
  info: { contractAddress: string; version: number; fundTxHash: string },
  observed?: Task,
): Promise<Task | null> {
  let already: Task | null = null;
  const task = await mutateTask(id, (row) => {
    if (row.rewardType !== "usdc-v2") return false;
    if (observed && (row.poster !== observed.poster || !sameEscrowFunding(row, observed))) return false;
    // Idempotent: a second verified fund report for the same task changes nothing.
    if (row.escrowTxHash && hasEscrowBinding(row)) { already = row; return false; }
    if (row.escrowV2RefundTx || row.settlementTx) return false;
    if (row.escrowV2Address && row.escrowV2Address.toLowerCase() !== info.contractAddress.toLowerCase()) return false;
    if (row.escrowV2Version != null && row.escrowV2Version !== info.version) return false;
    // Book the deposit for refund even if a historical holder differs from
    // the contract recipient. Keep that holder. Neither person can submit a
    // payable proof on the mismatched row.
    row.escrowTxHash = info.fundTxHash;
    row.escrowV2Address = info.contractAddress;
    row.escrowV2Version = info.version;
    return true;
  });
  return task ?? already;
}

// Keep the first approval. An issued wallet payload can be signed later.
export async function lockPaymentClaim(
  id: string,
  expected: DecidedProof,
  funding?: Pick<Task, "escrowV2Address" | "escrowV2Version" | "escrowTxHash" | "bountyUsdc">,
): Promise<Task | null> {
  return mutateTask(id, (task) => {
    if (task.settlementTx || task.escrowV2RefundTx) return false;
    if (task.rewardType !== "usdc-v2" || ![2, 3, 4].includes(task.escrowV2Version ?? 0) || !task.escrowTxHash || !task.escrowV2Address) return false;
    if (funding && !sameEscrowFunding(task, funding)) return false;
    if (!expected.proofSubmissionId || !hasAcceptedProof(task) || !sameProof(task, expected)) return false;
    if (task.paymentClaim) return hasPaymentApproval(task);
    task.paymentClaim = {
      claimId: task.claimId ?? null,
      recipient: task.claimant!,
      proofSubmissionId: expected.proofSubmissionId,
      at: Date.now(),
    };
    return true;
  });
}

function sameEscrowFunding(
  row: Task,
  funding: Pick<Task, "escrowV2Address" | "escrowV2Version" | "escrowTxHash" | "bountyUsdc">,
): boolean {
  return row.escrowV2Address === funding.escrowV2Address && row.escrowV2Version === funding.escrowV2Version &&
    row.escrowTxHash === funding.escrowTxHash && row.bountyUsdc === funding.bountyUsdc;
}

export async function markEscrowV2Settled(task: Task, releaseTxHash: string, paidUsdc: number): Promise<Task | null> {
  const updated = await mutateTask(task.id, (row) => {
    if (row.rewardType !== "usdc-v2" || row.settlementTx || row.escrowV2RefundTx) return false;
    if (!sameEscrowFunding(row, task) || !sameProof(row, decidedFrom(task)) || !hasPaymentApproval(row)) return false;
    row.pendingRelease = false;
    row.settlementTx = releaseTxHash;
    row.escrowV2PaidUsdc = paidUsdc;
    row.completionCount = Math.max(row.completionCount ?? 0, 1);
    return true;
  });
  if (updated) await recordFundingReward(updated).catch(() => {});
  return updated;
}

export async function recordUnmatchedEscrowPayout(task: Task, txHash: string, recipient: string, paidUsdc: number): Promise<void> {
  const redis = getRedis();
  if (!redis) throw new Error("Task storage is unavailable");
  await redis.set(`escrow:unmatched-payout:${task.id}:${txHash.toLowerCase()}`, {
    taskId: task.id, txHash, recipient, paidUsdc, contract: task.escrowV2Address, rail: task.escrowV2Version,
  }, { nx: true });
}

export async function markEscrowV2Refunded(task: Task, refundTxHash: string): Promise<boolean> {
  const { escrowV2Address: address, escrowV2Version: version } = task;
  if (!address || version == null) return false;
  const updated = await mutateTask(task.id, (row) => {
    if (row.rewardType !== "usdc-v2" || row.settlementTx || row.escrowV2RefundTx) return false;
    if (row.poster !== task.poster || row.bountyUsdc !== task.bountyUsdc) return false;
    if (row.escrowV2Address && row.escrowV2Address.toLowerCase() !== address.toLowerCase()) return false;
    if (row.escrowV2Version != null && row.escrowV2Version !== version) return false;
    if (task.escrowTxHash && row.escrowTxHash !== task.escrowTxHash) return false;
    // A verified refund can pin a legacy deposit even when its old funding
    // transaction is outside the log scan. Never invent a funding hash.
    row.escrowV2Address = address;
    row.escrowV2Version = version;
    row.escrowV2RefundTx = refundTxHash;
    row.pendingRelease = false;
    if (row.status !== "completed") row.status = "expired";
    return true;
  });
  return updated !== null;
}

// PATCH sets only the agent, onto the row as it is now (FAVOUR12 round 2,
// finding 4). It used to write back the whole task it read before its auth.
export async function setTaskAgent(id: string, agent: Task["agent"]): Promise<Task | null> {
  return mutateTask(id, (task) => { task.agent = agent; return true; });
}

// Links an existing task to a campaign (admin backfill for tasks created before
// campaign linking existed). Pass null to unlink.
export async function setTaskCampaign(id: string, campaignId: string | null): Promise<Task | null> {
  return mutateTask(id, (task) => {
    if (campaignId) {
      task.campaignId = campaignId;
    } else {
      delete task.campaignId;
    }
    return true;
  });
}

export async function setOnChainId(id: string, onChainId: number, escrowTxHash: string): Promise<Task | null> {
  if (!(await getTask(id))) return null;
  // Invariant 6: refuse to bind an escrow that already funds another task.
  if (!(await claimOnChainId(onChainId, id))) {
    throw new Error(`escrow ${onChainId} is already bound to another task`);
  }
  return mutateTask(id, (task) => {
    task.onChainId = onChainId;
    task.escrowTxHash = escrowTxHash;
    return true;
  });
}

export async function setDonStakeTxHash(id: string, txHash: string): Promise<Task | null> {
  return mutateTask(id, (task) => { task.donStakeTxHash = txHash; return true; });
}

export async function setAttestationHash(id: string, txHash: string): Promise<Task | null> {
  return mutateTask(id, (task) => { task.attestationTxHash = txHash; return true; });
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
function settleLatePass(task: Task): string | null {
  const max = Math.max(1, task.maxCompletions ?? 1);
  if (isSinglePayout(task)) {
    task.status = "completed";
    if (task.rewardType === "usdc-v2" && task.escrowTxHash && !task.settlementTx && !task.escrowV2RefundTx) task.pendingRelease = true;
    return null;
  }
  task.completionCount = (task.completionCount || 0) + 1;
  // This person's slot in the completer set. The caller takes it BEFORE the
  // commit, as before FAVOUR13: a slot write that fails must stop the change,
  // not leave a committed pass with no slot (FAVOUR13 round 2, finding 8).
  const completer = task.claimant?.toLowerCase() ?? null;
  if (task.completionCount >= max) {
    task.status = "completed";
    return completer;
  }
  endClaim(task);
  return completer;
}

// Takes a person's completer slot. SADD is idempotent, so a retried transition
// may take it again safely. Returns true if this call added it.
async function takeCompleterSlot(taskId: string, completer: string | null): Promise<boolean> {
  if (!completer) return false;
  return Number(await getRedis()!.sadd(completedClaimantsKey(taskId), completer)) === 1;
}

// A late pass takes the slot before its commit. If the transition is then
// refused (the proof changed under it), a slot this transition added is given
// back, so the person is not told later that they already finished it
// (FAVOUR14 round 1, finding 11).
async function withSlotRollback(id: string, run: (take: (completer: string | null) => Promise<void>) => Promise<Task | null>): Promise<Task | null> {
  const added = new Set<string>();
  const take = async (completer: string | null) => { if (await takeCompleterSlot(id, completer)) added.add(completer!); };
  let out: Task | null = null;
  try {
    out = await run(take);
    return out;
  } finally {
    if (!out && added.size) {
      await getRedis()!.srem(completedClaimantsKey(id), ...added).catch((err) => console.error(`[Store] slot not given back on ${id}:`, err));
    }
  }
}

// `decided` is the proof the caller looked at (its holder and proof id). When
// given, the decision applies only if that proof is still the one on the row:
// a reject and a new claim in between must not hand this decision to the next
// helper (FAVOUR12 round 3, finding 3).
// Since FAVOUR14 it also names the claim (lib/claim-epoch.ts). A row with a
// claim id always has a proof id while a proof is on it, so null matches null
// only on a legacy claim.
export type { DecidedProof };
function sameProof(task: Task, decided: DecidedProof): boolean {
  const proof = task.proofSubmissionId ?? null;
  return sameHolder(task.claimant, decided.claimant) &&
    (task.claimId ?? null) === (decided.claimId ?? null) &&
    proof === (decided.proofSubmissionId ?? null) &&
    (proof !== null || !task.claimId);
}

export async function posterConfirm(id: string, approved: boolean, decided: DecidedProof): Promise<Task | null> {
  return withSlotRollback(id, (take) => mutateTask(id, async (task) => {
    if ((task.companyCampaignId && task.rewardType !== "usdc-v2") || task.verificationResult?.verdict !== "flag") return false;

    // A flag can be decided once (2026-10-05). A single-reply favour keeps its
    // "flag" verdict after an approval, so a second approval used to pass the check
    // above and credit the person again. A flagged proof is always on a claimed task.
    if (task.status !== "claimed") return false;
    if (!sameProof(task, decided)) return false;

    if (approved) {
      if (task.rewardType === "usdc-v2") task.verificationResult = { ...task.verificationResult, verdict: "pass" };
      await take(settleLatePass(task));
    } else if (claimLocked(task)) {
      keepBoundClaimant(task);
    } else {
      endClaim(task);
    }
    task.aiFollowUp = null;
    return true;
  }));
}

export async function setFollowUp(id: string, question: string, confidence: number, about: DecidedProof): Promise<Task | null> {
  return mutateTask(id, (task) => {
    // Only onto the proof the question is about, while it is still held.
    if (task.status !== "claimed" || !sameProof(task, about)) return false;
    task.aiFollowUp = { question, status: "pending", initialConfidence: confidence };
    return true;
  });
}

export async function resolveFollowUp(
  id: string,
  result: { verdict: "pass" | "flag" | "fail"; reasoning: string; confidence: number },
  decided: DecidedProof,
): Promise<Task | null> {
  return withSlotRollback(id, (take) => mutateTask(id, async (task) => {
    // A follow-up verdict applies only to a favour that is still claimed (2026-10-05).
    // The expiry cron and a cancel change the status and leave the follow-up pending.
    // Without this check a late answer turned an expired or cancelled favour into
    // "completed" (or reopened it), and the route then credited the person and tried
    // to release an escrow the cron may already have refunded.
    if (task.status !== "claimed") return false;
    if (!sameProof(task, decided)) return false;
    task.aiFollowUp = task.aiFollowUp ? { ...task.aiFollowUp, status: "resolved" } : null;
    task.verificationResult = result;
    if (result.verdict === "pass") {
      await take(settleLatePass(task));
    } else if (result.verdict === "fail" && claimLocked(task)) {
      keepBoundClaimant(task);
    } else if (result.verdict === "fail") {
      endClaim(task);
      task.verificationResult = result;
    }
    return true;
  }));
}
