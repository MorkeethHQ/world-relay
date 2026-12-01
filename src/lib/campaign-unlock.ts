import { randomUUID } from "node:crypto";
import { parseUnits } from "viem";
import type { Task } from "./types";
import { getCampaign } from "./campaigns";
import { getRedis } from "./redis";
import { getPayoutClients, USDC_ADDRESS } from "./escrow";
import { trackEvent } from "./track";

// Campaign-unlock mechanic (spec: vault campaign-unlock-mechanic.md, decided
// Jul 5: threshold unlock, off-chain MVP, Orb is the key).
//
// Money invariants honored here (SECURITY-INVARIANTS.md):
// - Cash unlocks ONLY through the clean gate: AI verdict "pass" + Orb-verified
//   claimant + threshold of counted completions. Flags and non-Orb never count.
// - Paid means settled: the payout tx hash is persisted BEFORE awaiting the
//   receipt (a timeout must not lose a broadcast tx), and `paid` flips true only
//   on a confirmed success receipt. An ambiguous attempt is held for
//   reconciliation. A confirmed revert can authorize one bound replacement.
// - The pot is a HARD cap enforced by slot reservation BEFORE the transfer is
//   sent, so concurrent unlocks cannot overdraw it.
//
// Redis keys:
//   unlock:{campaignId}:progress:{wallet}  counted clean completions (capped)
//   unlock:{campaignId}:state:{wallet}     {reserved, payTx, paid}
//   unlock:{campaignId}:paidCount          reserved slots (pot accounting)
//   unlock:{campaignId}:attempt:{wallet}  durable, unique broadcast reservation and hash
//   unlock:retry                           set of "{campaignId}|{wallet}" needing reconciliation

export type UnlockState = {
  reserved: boolean;
  payTx: string | null;
  paid: boolean;
};

export type PayoutResult = { hash: string; confirm: () => Promise<boolean> };
export type PayoutSender = (recipient: `0x${string}`, amountUsdc: number) => Promise<PayoutResult | null>;

type PayoutAttempt = {
  campaignId: string;
  recipient: string;
  sender: string | null;
  token: string;
  chainId: number;
  amountUnits: string;
  createdAt: string;
  hash: string | null;
  phase?: "ready" | "sending";
  retryOf?: string;
};

// Queue first: if Redis refuses it, neither the budget nor the payout changes.
const RESERVE_PAYOUT = `
  if redis.call("GET", KEYS[4]) ~= ARGV[1] then return 0 end
  local rawState = redis.call("GET", KEYS[2])
  local state = rawState and cjson.decode(rawState) or {}
  local rawAttempt = redis.call("GET", KEYS[1])
  local attempt = rawAttempt and cjson.decode(rawAttempt) or nil
  if state.paid then return 0 end
  if attempt and attempt.phase == "ready" then return 1 end
  local count = tonumber(redis.call("GET", KEYS[3]) or "0")
  if not count or count < 0 or count % 1 ~= 0 then return 0 end
  if ARGV[5] == "" then
    if attempt or state.reserved or type(state.payTx) == "string" then return 0 end
    count = count + 1
    if count > tonumber(ARGV[4]) then return 0 end
  else
    if not state.reserved or count == 0 then return 0 end
    if (attempt and (attempt.hash ~= ARGV[5] or attempt.retryOf)) or
       (not attempt and state.payTx ~= ARGV[5]) then return 0 end
  end
  redis.call("SADD", KEYS[5], ARGV[6])
  redis.call("MSET", KEYS[1], ARGV[2], KEYS[2], ARGV[3], KEYS[3], tostring(count))
  return 1
`;

// A reserved attempt is known unsent until this transition. A lost response
// from the transition itself is ambiguous and must hold the attempt.
const CLAIM_PAYOUT = `
  if redis.call("GET", KEYS[2]) ~= ARGV[1] then return 0 end
  local raw = redis.call("GET", KEYS[1])
  if not raw then return 0 end
  local attempt = cjson.decode(raw)
  if attempt.phase ~= "ready" then return 0 end
  return redis.call("SET", KEYS[1], ARGV[2]) and 1 or 0
`;

const RELEASE_LOCK = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
  return 0
`;

const USDC_TRANSFER_ABI = [{
  name: "transfer",
  type: "function",
  stateMutability: "nonpayable",
  inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }],
  outputs: [{ name: "", type: "bool" }],
}] as const;

async function defaultSendPayout(
  clients: NonNullable<ReturnType<typeof getPayoutClients>>,
  recipient: `0x${string}`,
  amountUsdc: number,
): Promise<PayoutResult> {
  const hash = await clients.wallet.client.writeContract({
    address: USDC_ADDRESS,
    abi: USDC_TRANSFER_ABI,
    functionName: "transfer",
    args: [recipient, parseUnits(amountUsdc.toString(), 6)],
  });
  return {
    hash,
    confirm: async () => {
      const receipt = await clients.pub.waitForTransactionReceipt({ hash });
      return receipt.transactionHash === hash && receipt.status === "success";
    },
  };
}

async function resolveTxOnChain(hash: string): Promise<"success" | "reverted" | "unknown"> {
  const clients = getPayoutClients();
  if (!clients) return "unknown";
  try {
    const rcpt = await clients.pub.getTransactionReceipt({ hash: hash as `0x${string}` });
    if (rcpt.transactionHash !== hash) return "unknown";
    return rcpt.status === "success" ? "success" : "reverted";
  } catch {
    return "unknown";
  }
}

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

async function saveState(campaignId: string, wallet: string, state: UnlockState): Promise<void> {
  const redis = getRedis();
  if (!redis || !await redis.set(stateKey(campaignId, wallet), JSON.stringify(state))) {
    throw new Error("Unlock state could not be saved");
  }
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
  sendPayout?: PayoutSender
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

  const unlockTx = await tryUnlockPayout(campaignId, wallet, sendPayout);
  return { counted: progress > current, unlockTx };
}

// Use the old lock during reconciliation and reservation. The durable claim
// protects new workers after the lock expires. Old workers must drain first.
export async function tryUnlockPayout(
  campaignId: string,
  wallet: string,
  sendPayout?: PayoutSender
): Promise<string | null> {
  const campaign = getCampaign(campaignId);
  const redis = getRedis();
  if (!campaign?.unlock || !redis || !/^0x[0-9a-f]{40}$/i.test(wallet)) return null;

  const recipient = wallet.toLowerCase() as `0x${string}`;
  const amount = campaign.unlock.unlockAmount;
  const amountUnits = parseUnits(amount.toString(), 6).toString();
  const key = `unlock:${campaignId}:attempt:${recipient}`;
  const lockKey = `unlock:${campaignId}:lock:${recipient}`;
  const lockOwner = randomUUID();
  const retry = `${campaignId}|${recipient}`;
  let locked = false;

  const settle = async (hash: string) => {
    await saveState(campaignId, recipient, { reserved: true, paid: true, payTx: hash });
    await redis.srem("unlock:retry", retry);
    return hash;
  };

  try {
    locked = Boolean(await redis.set(lockKey, lockOwner, { nx: true, px: 60_000 }));
    if (!locked) return null;
    const state = await loadState(campaignId, recipient);
    if (state.paid) {
      await redis.srem("unlock:retry", retry);
      return state.payTx;
    }

    const raw = await redis.get<PayoutAttempt | string>(key);
    const existing = typeof raw === "string" ? JSON.parse(raw) as PayoutAttempt : raw;
    const knownHash = existing?.hash ?? state.payTx;
    let revertedHash: string | undefined;
    if (knownHash) {
      const result = await resolveTxOnChain(knownHash);
      if (result === "success") return await settle(knownHash);
      if (result !== "reverted" || existing?.retryOf) return null;
      revertedHash = knownHash;
    } else if (existing?.phase !== "ready" && (existing || state.reserved)) {
      return null;
    }

    const clients = sendPayout ? null : getPayoutClients();
    const submit = sendPayout ?? (clients && ((to, usd) => defaultSendPayout(clients, to, usd)));
    if (!submit) {
      await redis.sadd("unlock:retry", retry);
      return null;
    }

    const sender = clients?.wallet.account.address ?? null;
    if (existing && (existing.sender !== sender || existing.amountUnits !== amountUnits ||
        existing.campaignId !== campaignId || existing.recipient !== recipient ||
        existing.chainId !== 480 || existing.token !== USDC_ADDRESS)) return null;
    // A legacy row has no saved settlement terms. It can reconcile the hash,
    // but only a bound attempt can authorize a replacement transfer.
    if (revertedHash && !existing) return null;

    const attempt: PayoutAttempt = existing?.phase === "ready" ? existing : {
      campaignId, recipient, sender, token: USDC_ADDRESS, chainId: 480, amountUnits,
      createdAt: new Date().toISOString(), hash: null, phase: "ready", retryOf: revertedHash,
    };
    const pending = JSON.stringify({ reserved: true, paid: false, payTx: null });
    const maxCount = Number(parseUnits(campaign.unlock.pot.toString(), 6) / BigInt(amountUnits));
    const reserved = await redis.eval(RESERVE_PAYOUT,
      [key, stateKey(campaignId, recipient), paidCountKey(campaignId), lockKey, "unlock:retry"],
      [lockOwner, JSON.stringify(attempt), pending, maxCount, revertedHash ?? "", retry]);
    if (reserved !== 1) return null;

    const sending: PayoutAttempt = { ...attempt, phase: "sending" };
    if (await redis.eval(CLAIM_PAYOUT, [key, lockKey], [lockOwner, JSON.stringify(sending)]) !== 1) return null;

    const result = await submit(recipient, amount);
    if (!result) return null;
    if (!await redis.set(key, JSON.stringify({ ...sending, hash: result.hash }))) return null;
    if (!await result.confirm()) return null;

    const paid = await settle(result.hash);
    trackEvent("unlock_paid", { campaignId, amount }).catch(() => {});
    return paid;
  } catch (err) {
    console.error(`[Unlock] Payout requires reconciliation for ${campaignId}`, err);
    return null;
  } finally {
    if (locked) {
      await redis.eval(RELEASE_LOCK, [lockKey], [lockOwner]).catch(() => {});
    }
  }
}

// The cron reconciles prior broadcasts. A durable hashless attempt is held.
export async function retryPendingUnlocks(
  sendPayout?: PayoutSender
): Promise<{ retried: number; settled: number }> {
  const redis = getRedis();
  if (!redis) return { retried: 0, settled: 0 };
  const entries = ((await redis.smembers("unlock:retry")) || []) as string[];
  let settled = 0;
  for (const entry of entries) {
    const [campaignId, wallet] = entry.split("|");
    if (!campaignId || !wallet) continue;
    const tx = await tryUnlockPayout(campaignId, wallet, sendPayout);
    if (tx) {
      await redis.srem("unlock:retry", entry);
      settled++;
    }
  }
  return { retried: entries.length, settled };
}
