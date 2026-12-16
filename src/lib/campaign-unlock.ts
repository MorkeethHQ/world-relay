import { randomUUID } from "node:crypto";
import { parseUnits } from "viem";
import type { Task } from "./types";
import { getCampaign, getCampaigns } from "./campaigns";
import { getRedis } from "./redis";
import { getPayoutClients, USDC_ADDRESS } from "./escrow";
import { trackEvent } from "./track";
import {
  ACQUIRE_LEASE, CLAIM, CLEANUP, EVENT_ACK, EVENT_CLAIM, FINALIZE, MARK_SEND, PROGRESS,
  RECORD_SEND_RESULT, RELEASE_LEASE, RESERVE, SEND_RECHECK,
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
//   the running build, lets a build write anything that changes payout state:
//   progress, lease, reservation, claim, send, send result, settlement, queue
//   cleanup and paid-event acknowledgement. A paused build writes nothing
//   else, except three releases of its own: its send marker once a send is
//   over (the drain), its payout lease and its paid-event claim.
// - A pause is confirmed (pauseStatus) only when the switch is closed and every
//   send authorized before it has finished.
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
//   unlock:{campaignId}:sending            send authorizations not yet finished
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

// What a helper sees of their own $2 campaign payouts (History). Read only: it
// never writes, never runs a script, and answers the same while payouts are
// paused. It returns a small derived shape and never the payout record, which
// holds the signed bytes, the nonce and the sender.
//   paid     a final settled payout, or an old-worker row marked paid
//   waiting  reserved for this helper, unsigned, and the running payout wallet
//            is the one it names; not sent yet
//   pending  signed or broadcast by the running payout wallet; not confirmed
//   on_hold  everything else: no signer when it ran, a signer change, a failed
//            send, or an old reserved row. Nothing is promised for these.
export type MyPayoutStatus = "paid" | "waiting" | "pending" | "on_hold";
export type MyPayout = {
  campaignId: string;
  campaignName: string;
  amountUsdc: number;
  status: MyPayoutStatus;
  payTx: string | null;
};

function payoutStatus(rec: PayoutRecord | null, old: UnlockState | null, sender: string | null): { status: MyPayoutStatus; payTx: string | null } | null {
  if (rec?.state === "settled") return { status: "paid", payTx: rec.settledHash ?? null };
  // The worker stops on an old paid row but leaves its own not_claimed record.
  if (old?.paid) return { status: "paid", payTx: old.payTx ?? null };
  if (!rec) return old?.reserved ? { status: "on_hold", payTx: null } : null;
  const ours = !!sender && rec.terms?.sender === sender;
  if (rec.state === "reserved_unsigned" && ours) return { status: "waiting", payTx: null };
  if ((rec.state === "signed" || rec.state === "broadcast_unresolved") && ours && rec.signed?.sender === sender) {
    return { status: "pending", payTx: null };
  }
  return { status: "on_hold", payTx: null };
}

export async function listMyPayouts(wallet: string): Promise<MyPayout[]> {
  const redis = getRedis();
  if (!redis) throw new Error("Payout records unavailable");
  if (!/^0x[0-9a-f]{40}$/i.test(wallet)) return [];
  const sender = getPayoutClients()?.wallet.account.address.toLowerCase() ?? null;
  const out: MyPayout[] = [];
  for (const campaign of getCampaigns()) {
    if (!campaign.unlock) continue;
    const rec = parseJson<PayoutRecord>(await redis.get(unlockKeys.record(campaign.id, wallet)));
    const old = parseJson<UnlockState>(await redis.get(unlockKeys.state(campaign.id, wallet)));
    const st = payoutStatus(rec, old, sender);
    if (!st) continue;
    out.push({ campaignId: campaign.id, campaignName: campaign.name, amountUsdc: campaign.unlock.unlockAmount, ...st });
  }
  return out;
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

  // Count DISTINCT tasks, capped at maxCountedPerUser, in one write that also
  // checks the P6 switch. sadd is idempotent, so repeating the same
  // (multi-completion) task never advances progress. While payouts are paused,
  // or the switch names another build, the proof counts for nothing here.
  let current: number, progress: number;
  try {
    const res = await redis.eval(PROGRESS,
      [progressKey(campaignId, wallet), unlockKeys.writerSwitch(campaignId)],
      [task.id, campaign.unlock.maxCountedPerUser, currentBuildId(options)]);
    if (!Array.isArray(res)) return none;
    [current, progress] = res.map(Number);
  } catch {
    console.error(`[Unlock] Progress not recorded in ${campaignId}: store_error`);
    return none;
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

// P6 confirmed pause. Read only: no build writes the switch. Confirmed means
// the switch is closed and every send authorized while it was open has
// finished. A marker left by a crashed send keeps the pause unconfirmed until
// an operator checks that payout (fails towards unconfirmed).
export async function pauseStatus(campaignId: string): Promise<{ open: boolean; inFlight: number; confirmed: boolean }> {
  const redis = getRedis();
  if (!redis) return { open: false, inFlight: 0, confirmed: false };
  const s = parseJson<{ open?: unknown }>(await redis.get(unlockKeys.writerSwitch(campaignId)));
  const open = !!s && s.open === true;
  const inFlight = Number((await redis.scard(unlockKeys.sending(campaignId))) || 0);
  return { open, inFlight, confirmed: !open && inFlight === 0 };
}

const EVENT_CLAIM_MS = 60_000;

// Pending member: "{campaignId}|{wallet}|{hash}". The payout ID is the first
// two parts. track.ts records the event at most once per payout ID, so a
// replay after a lost acknowledgement does not count it again. The pending
// entry is removed only after that write succeeded, by the replayer that
// claimed it, while the switch is open.
async function deliverPaidEvent(member: string, buildId: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  const [campaignId, wallet] = member.split("|");
  if (!campaignId || !wallet) return;
  const switchKey = unlockKeys.writerSwitch(campaignId);
  const claimKey = unlockKeys.eventClaim(member);
  const owner = randomUUID();
  if (await redis.eval(EVENT_CLAIM, [claimKey, switchKey], [owner, EVENT_CLAIM_MS, buildId]) !== "ok") return;
  try {
    const amount = getCampaign(campaignId)?.unlock?.unlockAmount ?? 0;
    await trackEvent("unlock_paid", { campaignId, amount }, { once: `${campaignId}|${wallet}` });
  } catch {
    console.error(`[Unlock] Paid event not recorded in ${campaignId}: kept pending`);
    await redis.eval(RELEASE_LEASE, [claimKey], [owner]).catch(() => {});
    return;
  }
  await redis.eval(EVENT_ACK, [unlockKeys.events, claimKey, switchKey], [member, owner, buildId]);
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

  const sendingKey = unlockKeys.sending(campaignId);

  const before = parseJson<PayoutRecord>(await redis.get(recordKey));
  if (before?.state === "settled") {
    // Queue cleanup is a payout write too: refused while paused.
    await redis.eval(CLEANUP, [unlockKeys.retry, switchKey], [buildId, JSON.stringify(members)]).catch(() => null);
    return before.settledHash ?? null;
  }
  if (before?.state === "needs_reconciliation") return null;

  const owner = randomUUID();
  let generation = -1;
  try {
    // P6: a paused or mismatched switch denies the lease, so nothing below runs.
    generation = Number(await redis.eval(ACQUIRE_LEASE, [leaseKey, recordKey, switchKey], [owner, LEASE_MS, payoutId, buildId]));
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
          [recordKey, oldStateKey, unlockKeys.retry, nonceKey, unlockKeys.events, switchKey, sendingKey],
          [payoutId, gen, op(), attemptId, hash, JSON.stringify(members), `${payoutId}|${hash}`, `${payoutId}|${attemptId}`, outcome, buildId]);
        const check = async (): Promise<string | null | undefined> => {
          for (const hash of rec.candidates ?? []) {
            const evidence = await readFinalEvidence(pub, hash, rec.terms!);
            if (evidence === "final_success") {
              if (await finalize(hash, "settled") !== "settled") return null;
              await deliverPaidEvent(`${payoutId}|${hash}`, buildId);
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
        // Only the current payout wallet broadcasts. A record signed by another
        // wallet (the escrow key before 8 Dec 2026, or any earlier signer) may
        // settle from final evidence above, but its bytes are never sent or
        // resent from here: held for an operator (P5, Oscar 3 Dec: old rows
        // stay held).
        if (rec.signed.sender !== clients.wallet.account.address.toLowerCase()) return null;
        // Broadcast only the committed bytes, after P6 passes again. The
        // authorization adds a send marker; the switch is checked once more
        // after its reply, and a closed switch revokes the marker unsent.
        const sendOp = op();
        const marker = `${payoutId}|${sendOp}`;
        if (await redis.eval(MARK_SEND, [recordKey, switchKey, sendingKey], [payoutId, gen, sendOp, attemptId, buildId, marker]) !== "ok") return null;
        if (await redis.eval(SEND_RECHECK, [switchKey, sendingKey], [buildId, marker]) !== "ok") return null;
        let result = "accepted";
        try {
          await pub.sendRawTransaction({ serializedTransaction: rec.signed.raw as `0x${string}` });
        } catch (err) {
          // "already known", a lost reply or a dropped socket: the evidence decides.
          result = `error:${err instanceof Error ? err.message.slice(0, 120) : "unknown"}`;
        }
        // Always clears the marker (the send is over); appends only while open.
        await redis.eval(RECORD_SEND_RESULT, [recordKey, switchKey, sendingKey],
          [payoutId, gen, op(), attemptId, sendOp, result, buildId, marker]).catch(() => null);
        const decided = await check();
        return decided ?? null;
      }
      return null;
    }
    return null;
  } catch {
    // A fixed reason only. Store and node errors can quote command arguments,
    // which include the signed transfer bytes (review 4, finding 3).
    console.error(`[Unlock] Payout held for reconciliation in ${campaignId}: step_failed`);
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
  const buildId = currentBuildId(options);
  for (const member of ((await redis.smembers(unlockKeys.events)) || []) as string[]) {
    await deliverPaidEvent(member, buildId).catch(() => {
      console.error("[Unlock] Paid event replay failed: kept pending");
    });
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
