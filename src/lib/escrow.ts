import { createWalletClient, createPublicClient, http, parseUnits, formatUnits, encodeFunctionData, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { worldchain } from "viem/chains";
import { getRedis } from "./redis";
import { DEADLINE_PASSED, OTHER_WALLET, listForPerson, NEEDS_PERSON_SET } from "./needs-person";
import { parkedPayout, parkPayout, PAYOUTS_OPEN_LUA, SERVER_PAYOUTS_KEY, serverPayoutsOpen, unparkPayout } from "./server-payouts";
import { custodyClosed } from "./custody";

const RPC_URL = "https://worldchain-mainnet.g.alchemy.com/public";

export const USDC_ADDRESS = "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1" as const;
export const ESCROW_ADDRESS = (process.env.NEXT_PUBLIC_ESCROW_ADDRESS || "0x274C38eA9944f57D24A59fbEf558bba2264f9351") as `0x${string}`;

const ESCROW_ABI = [
  {
    name: "deposit",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "amount", type: "uint256" }],
    outputs: [],
  },
  {
    name: "withdraw",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "amount", type: "uint256" }],
    outputs: [],
  },
  {
    name: "createTask",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "_description", type: "string" },
      { name: "_bounty", type: "uint256" },
      { name: "_deadline", type: "uint256" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "createTaskFor",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "_agent", type: "address" },
      { name: "_description", type: "string" },
      { name: "_bounty", type: "uint256" },
      { name: "_deadline", type: "uint256" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "fundTask",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "_taskId", type: "uint256" },
      { name: "_amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    name: "claimTask",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "_taskId", type: "uint256" }],
    outputs: [],
  },
  {
    name: "releasePayment",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "_taskId", type: "uint256" }],
    outputs: [],
  },
  {
    name: "taskCount",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "getTask",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "_taskId", type: "uint256" }],
    outputs: [{
      name: "",
      type: "tuple",
      components: [
        { name: "agent", type: "address" },
        { name: "claimant", type: "address" },
        { name: "description", type: "string" },
        { name: "bounty", type: "uint256" },
        { name: "deadline", type: "uint256" },
        { name: "status", type: "uint8" },
      ],
    }],
  },
  {
    name: "balances",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "feeRate",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "communityRate",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "totalFeesCollected",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "version",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
  {
    name: "refund",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [{ name: "_taskId", type: "uint256" }],
    outputs: [],
  },
] as const;

const ERC20_ABI = [
  {
    name: "approve",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    name: "balanceOf",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "allowance",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

function getSignerKey(): string | null {
  const raw = process.env.XMTP_WALLET_KEY;
  return raw ? raw.trim() : null;
}

function getPublicClient() {
  return createPublicClient({
    chain: worldchain,
    transport: http(RPC_URL),
  });
}

function getWalletClient() {
  const key = getSignerKey();
  if (!key) return null;
  const formattedKey = key.startsWith("0x") ? key : `0x${key}`;
  const account = privateKeyToAccount(formattedKey as `0x${string}`);
  return { client: createWalletClient({ account, chain: worldchain, transport: http(RPC_URL) }), account };
}

// The campaign payout signer + public client (src/lib/campaign-unlock.ts).
// Payouts sign with their OWN wallet, FAVOUR_PAYOUT_WALLET_KEY (Oscar, 7 Dec
// 2026, card favour8-own-wallet-7dec: YES, OWN WALLET). The escrow key above
// keeps escrow, sweeps and the proxy upgrade; it never signs a payout, so an
// escrow send can no longer freeze a helper's payout nonce.
// Fails closed: no payout key, an unreadable key, or a payout key that is the
// escrow wallet each return null, and no payout is reserved or signed.
export function getPayoutClients() {
  const raw = process.env.FAVOUR_PAYOUT_WALLET_KEY?.trim();
  if (!raw) return null;
  let account: ReturnType<typeof privateKeyToAccount>;
  try {
    account = privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as `0x${string}`);
  } catch {
    console.error("[Payout] FAVOUR_PAYOUT_WALLET_KEY is not a valid key: payouts held");
    return null;
  }
  const escrow = getWalletClient();
  if (escrow && escrow.account.address.toLowerCase() === account.address.toLowerCase()) {
    console.error("[Payout] Payout wallet is the escrow wallet: payouts held");
    return null;
  }
  const wallet = { client: createWalletClient({ account, chain: worldchain, transport: http(RPC_URL) }), account };
  return { wallet, pub: getPublicClient() };
}

// ── Settlement state (atomic-or-recoverable release) ────────────
//
// releaseEscrow performs two on-chain steps: releasePayment (funds move to the
// relayer that claimed on the user's behalf) and a USDC forward to the real
// recipient. These cannot be a single atomic tx, so we persist per-task state
// in redis. A release is only reported as a success hash once the forward is
// confirmed. If the forward fails, released stays true and forwarded stays
// false so retryForward can finish settlement without double-releasing.

type Wallet = NonNullable<ReturnType<typeof getWalletClient>>;
type PubClient = ReturnType<typeof getPublicClient>;

type SettlementState = {
  released: boolean;
  forwarded: boolean;
  forwardTx: string | null;
  forwardBytes?: `0x${string}`;
  forwardSigner?: string;
  forwardRecipient?: string;
  /** The amount inside forwardBytes. */
  forwardUnits?: string;
};

function isValidRecipient(addr?: string | null): boolean {
  return !!addr && addr.startsWith("0x") && addr.length === 42;
}

async function loadSettlement(onChainId: number): Promise<SettlementState | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    const raw = await redis.get(`settle:${onChainId}`);
    if (!raw) return null;
    if (typeof raw === "string") return JSON.parse(raw) as SettlementState;
    return raw as SettlementState;
  } catch (err) {
    console.error(`[Escrow] Failed to load settlement state for ${onChainId}:`, err);
    return null;
  }
}

async function saveSettlement(onChainId: number, state: SettlementState): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(`settle:${onChainId}`, JSON.stringify(state));
    if (state.forwarded) {
      await redis.srem(NEEDS_PERSON_SET, String(onChainId));
      await unparkPayout(`escrow:${onChainId}`);
    }
  } catch (err) {
    console.error(`[Escrow] Failed to save settlement state for ${onChainId}:`, err);
  }
}

const USDC_TRANSFER_ABI = [{
  name: "transfer",
  type: "function",
  stateMutability: "nonpayable",
  inputs: [{ name: "to", type: "address" }, { name: "amount", type: "uint256" }],
  outputs: [{ name: "", type: "bool" }],
}] as const;

// A transfer may already have left the wallet and no record says which one.
// Nothing here can prove it did not, so nothing pays again: the row is held and
// listed for a person. The older builds stop on this marker too, because it
// never resolves to a receipt.
export const FORWARD_NEEDS_PERSON = "needs-person";

async function holdForPerson(redis: NonNullable<ReturnType<typeof getRedis>>, onChainId: number): Promise<void> {
  await redis.eval(`
    local raw = redis.call('GET', KEYS[1])
    if not raw then return 0 end
    local row = cjson.decode(raw)
    if row.forwarded then return 0 end
    if row.forwardTx ~= ARGV[1] then
      row.lastForwardTx = row.forwardTx
      row.forwardTx = ARGV[1]
      redis.call('SET', KEYS[1], cjson.encode(row))
    end
    redis.call('SADD', KEYS[2], ARGV[2])
    return 1
  `, [`settle:${onChainId}`, NEEDS_PERSON_SET], [FORWARD_NEEDS_PERSON, String(onChainId)]);
  await unparkPayout(`escrow:${onChainId}`); // opening payouts will not send this one
  console.error(`[Escrow] Task ${onChainId}: an earlier transfer may have been sent. Held for a person, nothing sent.`);
}

// Forwards the payout (bounty minus fees) to the recipient and only returns a
// success hash once the transfer is confirmed. On failure it leaves the
// settlement marked released-but-not-forwarded so it can be retried.
async function forwardPayout(
  onChainId: number,
  recipient: `0x${string}`,
  wallet: Wallet,
  pub: PubClient,
): Promise<string | null> {
  // Double-pay guard: a prior attempt may have BROADCAST a transfer whose receipt
  // we never observed (RPC timeout in waitForTransactionReceipt does NOT mean the
  // tx failed — it can still mine). Before sending a new transfer, resolve any
  // recorded forwardTx on-chain. Only re-send if it definitively reverted; if it
  // succeeded, adopt it; if still unknown/pending, back off (return null) rather
  // than risk a second transfer.
  const redis = getRedis();
  if (!redis) return null;
  const key = `settle:${onChainId}`;
  const raw = await redis.get<SettlementState | string>(key);
  const prior = typeof raw === "string" ? JSON.parse(raw) as SettlementState : raw;
  if (!prior?.released || (prior.forwardRecipient && prior.forwardRecipient !== recipient.toLowerCase())) return null;
  if (prior.forwarded) return prior.forwardTx;
  if (prior.forwardTx === FORWARD_NEEDS_PERSON) {
    await holdForPerson(redis, onChainId);
    return null;
  }
  if (prior.forwardTx) {
    try {
      const receipt = await pub.getTransactionReceipt({ hash: prior.forwardTx as `0x${string}` });
      if (receipt.transactionHash.toLowerCase() !== prior.forwardTx.toLowerCase()) return null;
      if (receipt.status === "success") {
        await saveSettlement(onChainId, { ...prior, forwarded: true });
        return prior.forwardTx;
      }
      if (receipt.status !== "reverted") return null;
      // A failed transfer can still succeed after a reorganisation. Replace it
      // only once its block is final and still part of the chain.
      const finalized = await pub.getBlock({ blockTag: "finalized" }).catch(() => null);
      if (finalized?.number == null || receipt.blockNumber > finalized.number) return null;
      const canonical = await pub.getBlock({ blockNumber: receipt.blockNumber }).catch(() => null);
      if (!canonical?.hash || canonical.hash !== receipt.blockHash) return null;
    } catch {
      // Only rebroadcast the identical, already reserved transaction, and not
      // while payouts are paused: a stop before the first send looks the same.
      if (!await serverPayoutsOpen({ ref: `escrow:${onChainId}`, to: recipient, units: prior.forwardUnits ?? "unknown" })) {
        if (prior.forwardBytes) await parkPayout(`escrow:${onChainId}`);
      } else if (prior.forwardBytes && prior.forwardSigner === wallet.account.address.toLowerCase() &&
          keccak256(prior.forwardBytes) === prior.forwardTx) {
        await wallet.client.sendRawTransaction({ serializedTransaction: prior.forwardBytes }).catch(() => null);
      }
      // It leaves the list by itself if a later run finds the receipt.
      await listForPerson(redis, String(onChainId), "a saved transfer has no receipt");
      return null;
    }
  }
  // Only this version saves the recipient, and it saves the signed transfer
  // before sending. A row without it comes from the older worker, which sent
  // first and saved second: a missing or failed hash there does not prove that
  // no other transfer went out.
  if (!prior.forwardRecipient) {
    await holdForPerson(redis, onChainId);
    return null;
  }
  if (!await serverPayoutsOpen({ ref: `escrow:${onChainId}`, to: recipient })) {
    await parkPayout(`escrow:${onChainId}`);
    return null;
  }

  try {
    const onChainTask = await pub.readContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "getTask",
      args: [BigInt(onChainId)],
    });
    const bountyAmount = onChainTask.bounty;
    const feeRate = await pub.readContract({ address: ESCROW_ADDRESS, abi: ESCROW_ABI, functionName: "feeRate" });
    const communityRate = await pub.readContract({ address: ESCROW_ADDRESS, abi: ESCROW_ABI, functionName: "communityRate" });
    const payout = bountyAmount - (bountyAmount * feeRate) / BigInt(10000) - (bountyAmount * communityRate) / BigInt(10000);

    const data = encodeFunctionData({ abi: USDC_TRANSFER_ABI, functionName: "transfer", args: [recipient, payout] });
    const prepared = await wallet.client.prepareTransactionRequest({ to: USDC_ADDRESS, data });
    const serializedTransaction = await wallet.client.signTransaction(prepared);
    const transferHash = keccak256(serializedTransaction);
    const reserved: SettlementState = {
      released: true, forwarded: false, forwardTx: transferHash, forwardBytes: serializedTransaction,
      forwardSigner: wallet.account.address.toLowerCase(), forwardRecipient: recipient.toLowerCase(), forwardUnits: payout.toString(),
    };
    // The pause is read in the write that reserves the transfer. Closing it
    // before this write stops the payment. Closing it after lets this one finish.
    // Opened for one, the favour, the person, the wallet and the amount are read here too.
    const locked = await redis.eval(PAYOUTS_OPEN_LUA + `
      if not payoutsOpen(KEYS[2], ARGV[3], ARGV[4], ARGV[5]) then return -1 end
      local raw = redis.call('GET', KEYS[1])
      if not raw then return 0 end
      local row = cjson.decode(raw)
      local hash = row.forwardTx
      if hash == nil or hash == cjson.null then hash = '' end
      if not row.released or row.forwarded or hash ~= ARGV[1] then return 0 end
      redis.call('SET', KEYS[1], ARGV[2])
      return 1
    `, [key, SERVER_PAYOUTS_KEY], [prior.forwardTx ?? "", JSON.stringify(reserved), `escrow:${onChainId}`, recipient, payout.toString()]);
    if (locked === -1) await parkPayout(`escrow:${onChainId}`);
    if (locked !== 1) return null;
    await wallet.client.sendRawTransaction({ serializedTransaction });
    const forwardRcpt = await pub.waitForTransactionReceipt({ hash: transferHash });
    // waitForTransactionReceipt does NOT throw on revert — it returns a receipt
    // with status "reverted". Never report a reverted transfer as paid. Keep the
    // hash recorded (forwarded:false) so the double-pay guard resolves it as
    // reverted and safely re-sends on the next attempt.
    if (forwardRcpt.status !== "success" || forwardRcpt.transactionHash.toLowerCase() !== transferHash.toLowerCase()) {
      console.error(`[Escrow] Task ${onChainId}: forward transfer ${transferHash} reverted on-chain`);
      await listForPerson(redis, String(onChainId), "a transfer to the helper failed on chain");
      return null;
    }

    await saveSettlement(onChainId, { ...reserved, forwarded: true });
    return transferHash;
  } catch (err) {
    console.error(`[Escrow] Forward payout failed for task ${onChainId}:`, err);
    return null;
  }
}

type LegacyReleaseAttempt = {
  hash: `0x${string}`;
  bytes: `0x${string}`;
  nonce: number;
  signer: string;
  recipient: string;
};

async function clearLegacyRelease(redis: NonNullable<ReturnType<typeof getRedis>>, key: string, attempt: LegacyReleaseAttempt) {
  await redis.eval(`
    local raw = redis.call('GET', KEYS[1])
    if raw and cjson.decode(raw).hash == ARGV[1] then return redis.call('DEL', KEYS[1]) end
    return 0
  `, [key], [attempt.hash]);
}

async function finishLegacyRelease(
  onChainId: number, recipient: `0x${string}`, attempt: LegacyReleaseAttempt,
  wallet: Wallet, pub: PubClient, redis: NonNullable<ReturnType<typeof getRedis>>, key: string, fresh: boolean,
): Promise<string | null> {
  if (attempt.recipient !== recipient.toLowerCase() || attempt.signer !== wallet.account.address.toLowerCase() ||
      keccak256(attempt.bytes) !== attempt.hash) return null;
  let receipt;
  if (fresh) {
    await wallet.client.sendRawTransaction({ serializedTransaction: attempt.bytes });
    receipt = await pub.waitForTransactionReceipt({ hash: attempt.hash });
  } else {
    try {
      receipt = await pub.getTransactionReceipt({ hash: attempt.hash });
    } catch {
      // A receipt can be missing even after funds moved. Retry with a new
      // nonce only if the saved nonce is spent and the same finalized block
      // still shows this escrow held by the relayer.
      const finalized = await pub.getBlock({ blockTag: "finalized" }).catch(() => null);
      if (finalized?.number != null && Number.isSafeInteger(attempt.nonce)) {
        const blockNumber = finalized.number;
        const count = await pub.getTransactionCount({ address: wallet.account.address, blockNumber });
        if (count > attempt.nonce) {
          const record = await pub.readContract({
            address: ESCROW_ADDRESS, abi: ESCROW_ABI, functionName: "getTask", args: [BigInt(onChainId)], blockNumber,
          });
          if (record.status === 1 && record.claimant.toLowerCase() === attempt.signer) {
            await clearLegacyRelease(redis, key, attempt);
          }
          return null;
        }
      }
      if (await serverPayoutsOpen({ ref: `escrow:${onChainId}`, to: recipient })) await wallet.client.sendRawTransaction({ serializedTransaction: attempt.bytes }).catch(() => null);
      else await parkPayout(`escrow:${onChainId}`);
      await listForPerson(redis, String(onChainId), "a saved release has no receipt");
      return null;
    }
  }
  if (receipt.transactionHash.toLowerCase() !== attempt.hash.toLowerCase()) return null;
  if (receipt.status === "reverted") {
    await clearLegacyRelease(redis, key, attempt);
    return null;
  }
  if (receipt.status !== "success") return null;
  const state: SettlementState = { released: true, forwarded: false, forwardTx: null, forwardRecipient: attempt.recipient };
  await redis.set(`settle:${onChainId}`, JSON.stringify(state), { nx: true });
  return forwardPayout(onChainId, recipient, wallet, pub);
}

export async function releaseEscrow(onChainId: number, recipientAddress?: string | null): Promise<string | null> {
  const wallet = getWalletClient();
  if (!wallet) {
    console.error("[Escrow] No signer key - cannot release payment");
    return null;
  }

  // Hard-fail on missing or invalid recipient. Without a valid recipient we
  // cannot forward the payout, so releasing on-chain would strand funds in the
  // relayer. Never report success in that case.
  if (!isValidRecipient(recipientAddress)) {
    console.error(`[Escrow] Task ${onChainId}: missing or invalid recipient, refusing to release`);
    return null;
  }
  const recipient = recipientAddress as `0x${string}`;

  // Mutual exclusion: releaseEscrow is called from two settlement paths (verify-
  // proof pass + the hourly reconcile cron) and can be manually re-triggered.
  // Two concurrent runs on the same task could both pass the double-pay guard's
  // "no forwardTx recorded yet" window and both transfer USDC. Serialize per task.
  // The forwardTx guard in forwardPayout remains the second line of defence if
  // this lock ever lapses (px) mid-settlement.
  const redis = getRedis();
  const lockKey = `settle:lock:${onChainId}`, run = `run:${crypto.randomUUID()}`;
  if (!redis) return null;
  const got = await redis.set(lockKey, run, { nx: true, px: 120_000 });
  if (!got) return null;

  try {
    const pub = getPublicClient();
    const raw = await redis.get<SettlementState | string>(`settle:${onChainId}`);
    const state = typeof raw === "string" ? JSON.parse(raw) as SettlementState : raw;
    if (state?.forwardRecipient && state.forwardRecipient !== recipient.toLowerCase()) return null;

    // Already fully settled in a prior attempt: return the confirmed forward tx.
    if (state?.released && state.forwarded && state.forwardTx) {
      return state.forwardTx;
    }
    // Released on-chain before but the forward failed: skip release (double-release
    // guard) and just retry the forward.
    if (state?.released && !state.forwarded) {
      return await forwardPayout(onChainId, recipient, wallet, pub);
    }

    const attemptKey = `settle:release:${onChainId}`;
    const saved = await redis.get<LegacyReleaseAttempt | string>(attemptKey);
    const attempt = typeof saved === "string" ? JSON.parse(saved) as LegacyReleaseAttempt : saved;
    if (attempt) return await finishLegacyRelease(onChainId, recipient, attempt, wallet, pub, redis, attemptKey, false);

    const onChainTask = await pub.readContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "getTask",
      args: [BigInt(onChainId)],
    });

    // Task must be Open or Claimed to proceed
    if (onChainTask.status !== 0 && onChainTask.status !== 1) {
      // The escrow already closed and no record here says who got the money.
      await listForPerson(redis, String(onChainId), "the escrow is closed on chain with no saved release");
      await unparkPayout(`escrow:${onChainId}`); // refunded or paid elsewhere: opening will not send this one
      return null;
    }

    // SECURITY (invariant 2): releasePayment pays the ON-CHAIN claimant. This flow
    // relies on the relayer being that claimant — for an Open task it claims just
    // below. But if the task is ALREADY Claimed by anyone other than the relayer
    // (an attacker calling claimTask() directly, or a runner self-claiming on-chain
    // via the client), releasePayment sends the escrow to THEM and forwardPayout
    // then pays `recipient` a second time out of the relayer's own USDC — theft +
    // double-pay. A funded escrow claimed on-chain by a non-relayer is compromised:
    // refuse, alert, and leave it for out-of-band handling. Never auto-release it.
    const relayer = wallet.account.address.toLowerCase();
    if (onChainTask.status === 1 && onChainTask.claimant.toLowerCase() !== relayer) {
      console.error(
        `[Escrow] Task ${onChainId}: on-chain claimant ${onChainTask.claimant} is not the relayer ${wallet.account.address} — refusing to release (on-chain claim hijack).`
      );
      await listForPerson(redis, String(onChainId), OTHER_WALLET);
      return null;
    }

    // Before the pause, so the list is right while payouts are closed too.
    if (onChainTask.status === 0 && onChainTask.deadline <= BigInt(Math.floor(Date.now() / 1000))) {
      await listForPerson(redis, String(onChainId), DEADLINE_PASSED);
      await unparkPayout(`escrow:${onChainId}`); // the escrow takes no claim now, so opening will not send this one
      return null;
    }

    if (!await serverPayoutsOpen({ ref: `escrow:${onChainId}`, to: recipient })) {
      await parkPayout(`escrow:${onChainId}`);
      return null;
    }

    // If Open, claim on-chain first (relayer claims on behalf of user)
    if (onChainTask.status === 0) {
      const claimHash = await wallet.client.writeContract({
        address: ESCROW_ADDRESS,
        abi: ESCROW_ABI,
        functionName: "claimTask",
        args: [BigInt(onChainId)],
      });
      const claimRcpt = await pub.waitForTransactionReceipt({ hash: claimHash });
      if (claimRcpt.status !== "success") {
        console.error(`[Escrow] Task ${onChainId}: claimTask ${claimHash} reverted, aborting release`);
        return null;
      }
    }

    const data = encodeFunctionData({ abi: ESCROW_ABI, functionName: "releasePayment", args: [BigInt(onChainId)] });
    const request = await wallet.client.prepareTransactionRequest({ to: ESCROW_ADDRESS, data });
    if (request.nonce == null) return null;
    const bytes = await wallet.client.signTransaction(request);
    const release: LegacyReleaseAttempt = {
      hash: keccak256(bytes), bytes, nonce: request.nonce, signer: relayer, recipient: recipient.toLowerCase(),
    };

    // Save the release identity before broadcasting. A receipt can still be
    // booked if the process stops after the transaction confirms.
    if (!await redis.set(attemptKey, JSON.stringify(release), { nx: true })) return null;
    return await finishLegacyRelease(onChainId, recipient, release, wallet, pub, redis, attemptKey, true);
  } catch (err) {
    console.error(`[Escrow] Failed to release task ${onChainId}:`, err);
    return null;
  } finally {
    // Remove only our own lock. After two minutes it can belong to another run or to an undo hold.
    await redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0", [lockKey], [run]).catch(() => {});
  }
}

// Retries only the USDC forward step for a task whose on-chain release already
// succeeded but whose forward failed. Never re-releases on-chain.
export async function retryForward(onChainId: number, recipientAddress?: string | null): Promise<string | null> {
  const wallet = getWalletClient();
  if (!wallet) {
    console.error("[Escrow] No signer key - cannot retry forward");
    return null;
  }
  if (!isValidRecipient(recipientAddress)) {
    console.error(`[Escrow] Task ${onChainId}: invalid recipient for forward retry`);
    return null;
  }
  const recipient = recipientAddress as `0x${string}`;

  const state = await loadSettlement(onChainId);
  if (!state || !state.released) {
    console.error(`[Escrow] Task ${onChainId}: no released settlement to retry forward`);
    return null;
  }
  if (state.forwarded && state.forwardTx) {
    return state.forwardTx;
  }
  return await forwardPayout(onChainId, recipient, wallet, getPublicClient());
}

// ── On-chain funding verification (server-side funding gate) ─────

export type OnChainTask = {
  agent: `0x${string}`;
  claimant: `0x${string}`;
  description: string;
  bounty: bigint;
  deadline: bigint;
  status: number;
};

export async function getEscrowTask(onChainId: number): Promise<OnChainTask | null> {
  try {
    const pub = getPublicClient();
    const t = await pub.readContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "getTask",
      args: [BigInt(onChainId)],
    });
    return {
      agent: t.agent,
      claimant: t.claimant,
      description: t.description,
      bounty: t.bounty,
      deadline: t.deadline,
      status: Number(t.status),
    };
  } catch (err) {
    console.error(`[Escrow] Failed to read task ${onChainId}:`, err);
    return null;
  }
}

// Verifies on-chain that an escrow task exists and is funded (bounty deposited,
// status Open or Claimed). When expectedUsdc is provided, the on-chain bounty
// must cover it so a client cannot claim a larger bounty than was funded.
export async function isEscrowTaskFunded(onChainId: number, expectedUsdc?: number): Promise<boolean> {
  const t = await getEscrowTask(onChainId);
  if (!t) return false;
  if (t.bounty <= BigInt(0)) return false;
  if (t.status !== 0 && t.status !== 1) return false;
  if (expectedUsdc !== undefined && Number.isFinite(expectedUsdc)) {
    try {
      const expected = parseUnits(String(expectedUsdc), 6);
      if (t.bounty < expected) return false;
    } catch {
      // If we cannot parse the expected amount, fall back to the bounty>0 check above.
    }
  }
  return true;
}

export async function refundEscrow(onChainId: number): Promise<string | null> {
  const wallet = getWalletClient();
  if (!wallet) {
    console.error("[Escrow] No signer key — cannot refund");
    return null;
  }

  try {
    const pub = getPublicClient();

    const onChainTask = await pub.readContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "getTask",
      args: [BigInt(onChainId)],
    });

    // Only refund tasks that are still Open (0) or Claimed (1)
    if (onChainTask.status !== 0 && onChainTask.status !== 1) {
      return null;
    }

    const hash = await wallet.client.writeContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "refund",
      args: [BigInt(onChainId)],
    });

    const receipt = await pub.waitForTransactionReceipt({ hash });
    return receipt.status === "success" ? hash : null;
  } catch (err) {
    console.error(`[Escrow] Failed to refund task ${onChainId}:`, err);
    return null;
  }
}

export async function createEscrowTask(
  description: string,
  bountyUsdc: number,
  deadlineHours: number
): Promise<{ onChainId: number; txHash: string } | null> {
  const wallet = getWalletClient();
  if (!wallet) return null;

  const pub = getPublicClient();
  const bountyWei = parseUnits(bountyUsdc.toString(), 6);

  try {
    const balance = await pub.readContract({
      address: USDC_ADDRESS,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [wallet.account.address],
    });

    if (balance < bountyWei) {
      console.error(`[Escrow] Insufficient USDC: have ${formatUnits(balance, 6)}, need ${bountyUsdc}`);
      return null;
    }

    const allowance = await pub.readContract({
      address: USDC_ADDRESS,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [wallet.account.address, ESCROW_ADDRESS],
    });

    if (allowance < bountyWei) {
      const approveTx = await wallet.client.writeContract({
        address: USDC_ADDRESS,
        abi: ERC20_ABI,
        functionName: "approve",
        args: [ESCROW_ADDRESS, parseUnits("1000", 6)],
      });
      await pub.waitForTransactionReceipt({ hash: approveTx });
    }

    // V2: deposit first, then create task from balance
    const depositTx = await wallet.client.writeContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "deposit",
      args: [bountyWei],
    });
    await pub.waitForTransactionReceipt({ hash: depositTx });

    const countBefore = await pub.readContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "taskCount",
    });

    const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineHours * 3600);
    const txHash = await wallet.client.writeContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "createTask",
      args: [description, bountyWei, deadline],
    });

    await pub.waitForTransactionReceipt({ hash: txHash });

    return { onChainId: Number(countBefore), txHash };
  } catch (err) {
    console.error("[Escrow] Failed to create task:", err);
    return null;
  }
}

// ── Agent-funded escrow (uses agent's own wallet key) ───────────

export async function createEscrowTaskWithKey(
  privateKey: string,
  description: string,
  bountyUsdc: number,
  deadlineHours: number
): Promise<{ onChainId: number; txHash: string } | null> {
  // Custody retired. This is the deepest ENTER path — it approves and deposits
  // real USDC into the escrow from a server-held key, bypassing every UI and
  // API gate above it. Closed here so no caller can reach the contract, whatever
  // route reaches this function. See src/lib/custody.ts.
  if (custodyClosed()) return null;
  const formattedKey = privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`;
  const account = privateKeyToAccount(formattedKey as `0x${string}`);
  const client = createWalletClient({ account, chain: worldchain, transport: http(RPC_URL) });
  const pub = getPublicClient();
  const bountyWei = parseUnits(bountyUsdc.toString(), 6);

  try {
    const balance = await pub.readContract({
      address: USDC_ADDRESS,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [account.address],
    });

    if (balance < bountyWei) {
      console.error(`[Escrow] Agent wallet ${account.address} insufficient USDC: have ${formatUnits(balance, 6)}, need ${bountyUsdc}`);
      return null;
    }

    const allowance = await pub.readContract({
      address: USDC_ADDRESS,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [account.address, ESCROW_ADDRESS],
    });

    if (allowance < bountyWei) {
      const approveTx = await client.writeContract({
        address: USDC_ADDRESS,
        abi: ERC20_ABI,
        functionName: "approve",
        args: [ESCROW_ADDRESS, parseUnits("1000", 6)],
      });
      await pub.waitForTransactionReceipt({ hash: approveTx });
    }

    // V2: deposit then create
    const depositTx = await client.writeContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "deposit",
      args: [bountyWei],
    });
    await pub.waitForTransactionReceipt({ hash: depositTx });

    const countBefore = await pub.readContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "taskCount",
    });

    const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineHours * 3600);
    const txHash = await client.writeContract({
      address: ESCROW_ADDRESS,
      abi: ESCROW_ABI,
      functionName: "createTask",
      args: [description, bountyWei, deadline],
    });

    await pub.waitForTransactionReceipt({ hash: txHash });
    return { onChainId: Number(countBefore), txHash };
  } catch (err) {
    console.error("[Escrow] Agent-funded task failed:", err);
    return null;
  }
}

// ── Double-or-Nothing resolution ────────────────────────────────

const DON_ADDRESS = (process.env.NEXT_PUBLIC_DON_ADDRESS || "") as `0x${string}`;

const DON_RESOLVE_ABI = [
  {
    name: "resolve",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "_taskId", type: "uint256" },
      { name: "_verified", type: "bool" },
    ],
    outputs: [],
  },
  {
    name: "tasks",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "", type: "uint256" }],
    outputs: [
      { name: "poster", type: "address" },
      { name: "runner", type: "address" },
      { name: "description", type: "string" },
      { name: "bounty", type: "uint256" },
      { name: "stake", type: "uint256" },
      { name: "deadline", type: "uint256" },
      { name: "status", type: "uint8" },
    ],
  },
] as const;

const DON_STAKED = 1;

// The first result is saved before anything is sent, so a pause, a crash or a
// failed send cannot lose it. The hourly job sends it later. The contract pays a
// staked bet once.
export async function resolveDon(donOnChainId: number, verified: boolean): Promise<string | null> {
  if (!DON_ADDRESS) return null;
  const wallet = getWalletClient();
  if (!wallet) {
    console.error("[DoN] No signer key — cannot resolve");
    return null;
  }

  try {
    const ref = `don:${donOnChainId}`;
    if (!await parkPayout(ref, { verified })) return null;
    if ((await parkedPayout<{ verified: boolean }>(ref))?.verified !== verified) return null;
    if (!await serverPayoutsOpen()) return null; // the bet contract names who is paid, so a bet is never opened alone
    const pub = getPublicClient();
    const bet = await pub.readContract({ address: DON_ADDRESS, abi: DON_RESOLVE_ABI, functionName: "tasks", args: [BigInt(donOnChainId)] });
    if (bet[6] !== DON_STAKED) {
      await unparkPayout(ref);
      return null;
    }
    const hash = await wallet.client.writeContract({
      address: DON_ADDRESS,
      abi: DON_RESOLVE_ABI,
      functionName: "resolve",
      args: [BigInt(donOnChainId), verified],
    });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") return null;
    await unparkPayout(ref);
    return hash;
  } catch (err) {
    console.error(`[DoN] Failed to resolve task ${donOnChainId}:`, err);
    return null;
  }
}

export async function getEscrowState(): Promise<{
  taskCount: number;
  escrowBalance: string;
  walletBalance: string;
  walletAddress: string | null;
}> {
  const pub = getPublicClient();
  const wallet = getWalletClient();

  const taskCount = await pub.readContract({
    address: ESCROW_ADDRESS,
    abi: ESCROW_ABI,
    functionName: "taskCount",
  });

  const escrowBalance = await pub.readContract({
    address: USDC_ADDRESS,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [ESCROW_ADDRESS],
  });

  let walletBalance = BigInt(0);
  let walletAddress: string | null = null;
  if (wallet) {
    walletAddress = wallet.account.address;
    walletBalance = await pub.readContract({
      address: USDC_ADDRESS,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [wallet.account.address],
    });
  }

  return {
    taskCount: Number(taskCount),
    escrowBalance: formatUnits(escrowBalance, 6),
    walletBalance: formatUnits(walletBalance, 6),
    walletAddress,
  };
}
