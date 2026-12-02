import { randomUUID } from "node:crypto";
import { parseUnits } from "viem";
import type { Task } from "./types";
import { getCampaign } from "./campaigns";
import { getRedis } from "./redis";
import { getPayoutClients, USDC_ADDRESS } from "./escrow";
import { trackEvent } from "./track";
import {
  ACQUIRE_LEASE, CLAIM, FINALIZE, MARK_SEND, RECORD_SEND_RESULT, RELEASE_LEASE, RESERVE,
  readFinalEvidence, signTransfer, unlockKeys,
  type EvidenceClient, type PayoutRecord, type PayoutTerms, type SigningWallet,
} from "./unlock-payout-safety";

// Campaign-unlock mechanic (spec: vault campaign-unlock-mechanic.md, decided
// Jul 5: threshold unlock, off-chain MVP, Orb is the key).
//
// Money invariants honored here (SECURITY-INVARIANTS.md):
// - Cash unlocks ONLY through the clean gate: AI verdict "pass" + Orb-verified
//   claimant + threshold of counted completions. Flags and non-Orb never count.
// - Payouts start paused (P6). Only an operator-set switch per campaign, naming
//   the running build, lets a build reserve, claim or broadcast.
// - Every lifecycle write is fenced by payout ID, attempt ID, generation, state
//   and action (P3), and is safe to replay after a lost reply.
// - The transfer is signed for a nonce taken from the relayer nonce record,
//   and the bytes, hash and nonce are committed before any broadcast (P2).
// - Paid means final: a final success receipt with the exact Transfer event
//   (P4). Reverts and unknown results are held. Nothing resends with a new nonce.
// - The pot is a HARD cap enforced by slot reservation BEFORE signing.
//
// Redis keys (see unlock-payout-safety.ts for the full list):
//   unlock:{campaignId}:progress:{wallet}  counted clean completions (capped)
//   unlock:{campaignId}:state:{wallet}     {reserved, payTx, paid}; old workers read it
//   unlock:{campaignId}:paidCount          reserved slots (pot accounting)
//   unlock:{campaignId}:payout:{wallet}    fenced payout record
//   unlock:{campaignId}:writer             operator switch {open, build}
//   unlock:relayer:{chainId}:{sender}      nonce record {next, owner, block}
//   unlock:retry                           set of "{campaignId}|{wallet}" in flight

export type UnlockState = {
  reserved: boolean;
  payTx: string | null;
  paid: boolean;
};

export type UnlockOptions = {
  // The build that is running. Defaults to the platform deployment ID. A
  // missing value denies every payout write (P6).
  buildId?: string;
  // Queue members to remove on a terminal write (the exact cron entry).
  retryMembers?: string[];
};

function stateKey(campaignId: string, wallet: string) {
  return `unlock:${campaignId}:state:${wallet.toLowerCase()}`;
}
// Progress is a SET of distinct task ids, not a counter: multi-completion tasks
// reopen after every pass, so a counter would let one user hit the threshold by
// repeating the same task three times with three near-identical proofs.
function progressKey(campaignId: string, wallet: string) {
  return `unlock:${campaignId}:progress:${wallet.toLowerCase()}`;
}
function paidCountKey(campaignId: string) {
  return `unlock:${campaignId}:paidCount`;
}

async function loadState(campaignId: string, wallet: string): Promise<UnlockState> {
  const redis = getRedis();
  const empty: UnlockState = { reserved: false, payTx: null, paid: false };
  if (!redis) return empty;
  const raw = await redis.get(stateKey(campaignId, wallet));
  if (!raw) return empty;
  return typeof raw === "string" ? (JSON.parse(raw) as UnlockState) : (raw as UnlockState);
}

export async function getUnlockProgress(campaignId: string, wallet: string): Promise<{
  progress: number;
  threshold: number;
  unlockAmount: number;
  paid: boolean;
  payTx: string | null;
  potExhausted: boolean;
} | null> {
  const campaign = getCampaign(campaignId);
  if (!campaign?.unlock) return null;
  const redis = getRedis();
  const progress = redis ? Number((await redis.scard(progressKey(campaignId, wallet))) || 0) : 0;
  const state = await loadState(campaignId, wallet);
  const paidCount = redis ? Number((await redis.get(paidCountKey(campaignId))) || 0) : 0;
  const potExhausted =
    !state.reserved && (paidCount + 1) * campaign.unlock.unlockAmount > campaign.unlock.pot;
  return {
    progress,
    threshold: campaign.unlock.unlockThreshold,
    unlockAmount: campaign.unlock.unlockAmount,
    paid: state.paid,
    payTx: state.paid ? state.payTx : null,
    potExhausted,
  };
}

// Called from the verify-proof PASS path only. Counts the completion toward the
// campaign's unlock when (and only when) the clean gate holds, then attempts the
// payout if the threshold is reached. Never throws to the caller.
export async function recordCampaignCompletion(
  task: Task,
  options: UnlockOptions = {}
): Promise<{ counted: boolean; unlockTx: string | null }> {
  const none = { counted: false, unlockTx: null };
  const campaignId = task.campaignId;
  if (!campaignId) return none;
  const campaign = getCampaign(campaignId);
  if (!campaign?.unlock) return none;
  const wallet = task.claimant;
  if (!wallet || !wallet.startsWith("0x") || wallet.length !== 42) return none;

  // The clean gate. verdict is checked by the caller (pass path), Orb here.
  if (campaign.unlock.requiresOrb && task.claimantVerification !== "orb") return none;
  if (task.verificationResult && task.verificationResult.verdict !== "pass") return none;

  const redis = getRedis();
  if (!redis) return none;

  // Count DISTINCT tasks, capped at maxCountedPerUser. sadd is idempotent, so
  // repeating the same (multi-completion) task never advances progress.
  const current = Number((await redis.scard(progressKey(campaignId, wallet))) || 0);
  let progress = current;
  if (current < campaign.unlock.maxCountedPerUser) {
    await redis.sadd(progressKey(campaignId, wallet), task.id);
    progress = Number((await redis.scard(progressKey(campaignId, wallet))) || 0);
  }

  if (progress < campaign.unlock.unlockThreshold) return { counted: progress > current, unlockTx: null };

  const unlockTx = await tryUnlockPayout(campaignId, wallet, options);
  return { counted: progress > current, unlockTx };
}

const LEASE_MS = 60_000;
const USDC_DECIMALS = 6;
const WORLD_CHAIN_ID = 480;

function currentBuildId(options: UnlockOptions): string {
  return options.buildId ?? process.env.VERCEL_DEPLOYMENT_ID ?? "";
}

function parseJson<T>(raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  return (typeof raw === "string" ? JSON.parse(raw) : raw) as T;
}

// P6 read before any write. A paused switch, or one naming another build,
// leaves storage untouched. The atomic writes check it again.
async function writerOpen(campaignId: string, buildId: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis || !buildId) return false;
  const s = parseJson<{ open?: unknown; build?: unknown }>(await redis.get(unlockKeys.writerSwitch(campaignId)));
  return !!s && s.open === true && s.build === buildId;
}

async function deliverPaidEvent(member: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  const [campaignId] = member.split("|");
  const amount = getCampaign(campaignId)?.unlock?.unlockAmount ?? 0;
  await trackEvent("unlock_paid", { campaignId, amount }).catch(() => {});
  await redis.srem(unlockKeys.events, member);
}

// One pass over a payout. Each step is one fenced, atomic, replay-safe write.
// Payout worker: reserve, sign and claim. Recovery: broadcast the committed
// bytes and settle only on final evidence. Nothing here retries with a fresh
// nonce, rebinds terms, refunds or exits an old reservation (P1, P5: not built).
export async function tryUnlockPayout(
  campaignId: string,
  wallet: string,
  options: UnlockOptions = {}
): Promise<string | null> {
  const campaign = getCampaign(campaignId);
  const redis = getRedis();
  if (!campaign?.unlock || !redis || !/^0x[0-9a-f]{40}$/i.test(wallet)) return null;

  const recipient = wallet.toLowerCase();
  const payoutId = `${campaignId}|${recipient}`;
  const recordKey = unlockKeys.record(campaignId, recipient);
  const leaseKey = unlockKeys.lease(campaignId, recipient);
  const oldStateKey = unlockKeys.state(campaignId, recipient);
  const switchKey = unlockKeys.writerSwitch(campaignId);
  const buildId = currentBuildId(options);
  const members = [...new Set([payoutId, ...(options.retryMembers ?? [])])];

  const before = parseJson<PayoutRecord>(await redis.get(recordKey));
  if (before?.state === "settled") {
    for (const m of members) await redis.srem(unlockKeys.retry, m);
    return before.settledHash ?? null;
  }
  if (before?.state === "needs_reconciliation") return null;
  // Only new reservations need the switch to be read first. In-flight payouts
  // can still be settled from final evidence while paused.
  if ((!before || before.state === "not_claimed") && !await writerOpen(campaignId, buildId)) return null;

  const owner = randomUUID();
  let generation = -1;
  try {
    generation = Number(await redis.eval(ACQUIRE_LEASE, [leaseKey, recordKey], [owner, LEASE_MS, payoutId]));
    if (generation < 1) return null;
    const gen = String(generation);
    const op = () => randomUUID();

    for (let step = 0; step < 6; step++) {
      const rec = parseJson<PayoutRecord>(await redis.get(recordKey));
      if (!rec || rec.generation !== generation) return null;
      const attemptId = rec.attemptId ?? "";

      if (rec.state === "not_claimed") {
        const clients = getPayoutClients();
        if (!clients) return null; // no signer: nothing is reserved or queued
        const amountUnits = parseUnits(campaign.unlock.unlockAmount.toString(), USDC_DECIMALS).toString();
        const terms: PayoutTerms = {
          chainId: WORLD_CHAIN_ID, token: USDC_ADDRESS.toLowerCase(), recipient,
          amountUnits, sender: clients.wallet.account.address.toLowerCase(),
        };
        const maxCount = Number(parseUnits(campaign.unlock.pot.toString(), USDC_DECIMALS) / BigInt(amountUnits));
        const res = await redis.eval(RESERVE,
          [recordKey, oldStateKey, unlockKeys.paidCount(campaignId), unlockKeys.retry, switchKey],
          [payoutId, gen, op(), randomUUID(), JSON.stringify(terms), maxCount, payoutId, buildId]);
        if (res !== "ok") return null;
        continue;
      }

      if (rec.state === "reserved_unsigned") {
        const clients = getPayoutClients();
        const terms = rec.terms;
        if (!clients || !terms) return null;
        const sender = clients.wallet.account.address.toLowerCase();
        if (sender !== terms.sender) return null; // signer change: P5, held
        const nonceKey = unlockKeys.nonce(terms.chainId, sender);
        const nrec = parseJson<{ next?: number; owner?: string; block?: unknown }>(await redis.get(nonceKey));
        if (!nrec || typeof nrec.next !== "number" || nrec.owner || nrec.block) return null;
        const observed = await clients.pub.getTransactionCount({ address: sender as `0x${string}`, blockTag: "finalized" });
        // May throw before anything is sent (gas estimation, empty relayer).
        // The attempt stays unsigned and in the queue for the next pass.
        const signed = await signTransfer(clients.wallet as unknown as SigningWallet, terms, nrec.next);
        const res = await redis.eval(CLAIM,
          [recordKey, nonceKey, switchKey, unlockKeys.escalations],
          [payoutId, gen, op(), attemptId, nrec.next, signed.raw, signed.hash, observed, buildId, sender, `${payoutId}|${attemptId}`]);
        if (res !== "ok") return null; // uncommitted bytes are discarded
        continue;
      }

      if (rec.state === "signed" || rec.state === "broadcast_unresolved") {
        const clients = getPayoutClients();
        if (!clients || !rec.terms || !rec.signed) return null;
        const pub = clients.pub as unknown as EvidenceClient;
        const nonceKey = unlockKeys.nonce(rec.terms.chainId, rec.signed.sender);
        const finalize = async (hash: string, outcome: "settled" | "reverted") => redis.eval(FINALIZE,
          [recordKey, oldStateKey, unlockKeys.retry, nonceKey, unlockKeys.events],
          [payoutId, gen, op(), attemptId, hash, JSON.stringify(members), `${payoutId}|${hash}`, `${payoutId}|${attemptId}`, outcome]);
        const check = async (): Promise<string | null | undefined> => {
          for (const hash of rec.candidates ?? []) {
            const evidence = await readFinalEvidence(pub, hash, rec.terms!);
            if (evidence === "final_success") {
              if (await finalize(hash, "settled") !== "settled") return null;
              await deliverPaidEvent(`${payoutId}|${hash}`);
              return hash;
            }
            if (evidence === "final_revert") {
              await finalize(hash, "reverted");
              return null;
            }
          }
          return undefined;
        };
        if (rec.state === "broadcast_unresolved") {
          const decided = await check();
          if (decided !== undefined) return decided;
        }
        // Broadcast only the committed bytes, after P6 passes again.
        const sendOp = op();
        if (await redis.eval(MARK_SEND, [recordKey, switchKey], [payoutId, gen, sendOp, attemptId, buildId]) !== "ok") return null;
        let result = "accepted";
        try {
          await pub.sendRawTransaction({ serializedTransaction: rec.signed.raw as `0x${string}` });
        } catch (err) {
          // "already known", a lost reply or a dropped socket: the evidence decides.
          result = `error:${err instanceof Error ? err.message.slice(0, 120) : "unknown"}`;
        }
        await redis.eval(RECORD_SEND_RESULT, [recordKey], [payoutId, gen, op(), attemptId, sendOp, result]).catch(() => null);
        const decided = await check();
        return decided ?? null;
      }
      return null;
    }
    return null;
  } catch (err) {
    console.error(`[Unlock] Payout held for reconciliation in ${campaignId}`, err);
    return null;
  } finally {
    if (generation >= 1) await redis.eval(RELEASE_LEASE, [leaseKey], [owner]).catch(() => {});
  }
}

// The cron. It replays undelivered unlock_paid events, then passes over each
// queued payout. It never creates a queue entry, so a helper who qualified
// while payouts were held is not queued here.
export async function retryPendingUnlocks(
  options: UnlockOptions = {}
): Promise<{ retried: number; settled: number }> {
  const redis = getRedis();
  if (!redis) return { retried: 0, settled: 0 };
  for (const member of ((await redis.smembers(unlockKeys.events)) || []) as string[]) {
    await deliverPaidEvent(member);
  }
  const entries = ((await redis.smembers(unlockKeys.retry)) || []) as string[];
  let settled = 0;
  for (const entry of entries) {
    const [campaignId, wallet] = entry.split("|");
    if (!campaignId || !wallet) continue;
    const tx = await tryUnlockPayout(campaignId, wallet, { ...options, retryMembers: [entry] });
    if (tx) settled++;
  }
  return { retried: entries.length, settled };
}
