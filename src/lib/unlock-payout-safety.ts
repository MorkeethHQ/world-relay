// Safe parts of the campaign unlock payment states (PAYMENT-STATES.md rev 3):
//   P3 generation fence for every lifecycle write,
//   P2 relayer nonce record and signed claim before broadcast,
//   P4 final evidence before any terminal payout state,
//   P6 default-paused writer switch bound to an operator-chosen build ID.
// Not built here: P1 old-row import, P5 retries and escalation deadlines,
// refunds and the exits for old reservations. Those payouts stay held.
//
// Every script is safe to run twice with the same arguments: the Upstash SDK
// re-sends a command after a lost reply. A repeated operation ID returns the
// result it recorded the first time and changes nothing.
import { decodeEventLog, encodeFunctionData, erc20Abi, keccak256 } from "viem";

export type PayoutRecordState =
  | "not_claimed"
  | "reserved_unsigned"
  | "signed"
  | "broadcast_unresolved"
  | "settled"
  | "needs_reconciliation";

export type PayoutTerms = {
  chainId: number;
  token: string;
  recipient: string;
  amountUnits: string;
  sender: string;
};

export type PayoutRecord = {
  payoutId: string;
  generation: number;
  state: PayoutRecordState;
  action?: "payout";
  attemptId?: string;
  terms?: PayoutTerms;
  slot?: boolean;
  signed?: { nonce: number; raw: string; hash: string; sender: string };
  candidates?: string[];
  sends?: Array<{ op: string; gen: number; result?: string }>;
  settledHash?: string;
  reason?: string;
};

export const unlockKeys = {
  record: (c: string, w: string) => `unlock:${c}:payout:${w.toLowerCase()}`,
  // The old worker's lock key doubles as the lease, so an old worker that
  // holds it still excludes the new one (and the other way round).
  lease: (c: string, w: string) => `unlock:${c}:lock:${w.toLowerCase()}`,
  state: (c: string, w: string) => `unlock:${c}:state:${w.toLowerCase()}`,
  paidCount: (c: string) => `unlock:${c}:paidCount`,
  // P6: one switch per campaign. Only an operator writes it. No build does.
  writerSwitch: (c: string) => `unlock:${c}:writer`,
  // P6 drain: one member per send authorized while the switch was open and
  // not yet finished. A pause is confirmed only when this set is empty.
  sending: (c: string) => `unlock:${c}:sending`,
  progress: (c: string, w: string) => `unlock:${c}:progress:${w.toLowerCase()}`,
  // P2: one nonce record per chain and sender. Only an operator creates or resets it.
  nonce: (chainId: number, sender: string) => `unlock:relayer:${chainId}:${sender.toLowerCase()}`,
  retry: "unlock:retry",
  escalations: "unlock:escalations",
  events: "unlock:events:pending",
  eventClaim: (member: string) => `unlock:events:claim:${member}`,
};

export const HASH_RE = /^0x[0-9a-f]{64}$/i;

const LIB = `
local function load(k)
  local raw = redis.call("GET", k)
  if not raw then return nil end
  return cjson.decode(raw)
end
local function gateOpen(k, build)
  local s = load(k)
  return type(s) == "table" and s.open == true and type(s.build) == "string"
    and s.build ~= "" and build ~= "" and s.build == build
end
local function fence(rec, payoutId, gen, attempt, st, action)
  if type(rec) ~= "table" then return false end
  if rec.payoutId ~= payoutId then return false end
  if tonumber(rec.generation) ~= tonumber(gen) then return false end
  if (rec.attemptId or "") ~= attempt then return false end
  if rec.state ~= st then return false end
  if (rec.action or "") ~= action then return false end
  return true
end
local function done(rec, op)
  if type(rec) == "table" and type(rec.ops) == "table" and rec.ops[op] then return rec.ops[op] end
  return nil
end
local function mark(rec, op, res)
  if type(rec.ops) ~= "table" then rec.ops = {} end
  rec.ops[op] = res
  return res
end
`;

// KEYS lease, record, switch. ARGV owner, leaseMs, payoutId, build.
// P3: every acquisition by a new owner adds 1 to the generation in the same write.
// P6: a paused or mismatched switch denies the lease and writes nothing, so a
// held payout keeps its generation, state and evidence untouched.
export const ACQUIRE_LEASE = LIB + `
if not gateOpen(KEYS[3], ARGV[4]) then return -2 end
local cur = redis.call("GET", KEYS[1])
local rec = load(KEYS[2])
if cur then
  if cur == ARGV[1] and type(rec) == "table" and rec.leaseOwner == ARGV[1] then return tonumber(rec.generation) end
  return -1
end
if type(rec) ~= "table" then rec = { payoutId = ARGV[3], state = "not_claimed", generation = 0 } end
if rec.payoutId ~= ARGV[3] then return -1 end
rec.generation = (tonumber(rec.generation) or 0) + 1
rec.leaseOwner = ARGV[1]
redis.call("SET", KEYS[1], ARGV[1], "PX", tonumber(ARGV[2]))
redis.call("SET", KEYS[2], cjson.encode(rec))
return rec.generation
`;

// KEYS lease. ARGV owner.
export const RELEASE_LEASE = `
if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
return 0
`;

// KEYS record, state, paidCount, retry, switch.
// ARGV payoutId, gen, op, attemptId, terms, maxCount, retryMember, build.
// P6: the switch and build ID are read in the reservation write. A paused or
// mismatched switch writes nothing at all, so no helper is queued while held.
export const RESERVE = LIB + `
local rec = load(KEYS[1])
local d = done(rec, ARGV[3]); if d then return d end
if not gateOpen(KEYS[5], ARGV[8]) then return "paused" end
if not fence(rec, ARGV[1], ARGV[2], "", "not_claimed", "") then return "stale" end
local st = load(KEYS[2])
if type(st) ~= "table" then st = {} end
if st.paid then return "old_paid" end
if st.reserved or type(st.payTx) == "string" then return "old_evidence" end
local count = tonumber(redis.call("GET", KEYS[3]) or "0")
if not count or count < 0 or count % 1 ~= 0 then return "bad_count" end
if count + 1 > tonumber(ARGV[6]) then return "cap" end
redis.call("SET", KEYS[3], tostring(count + 1))
redis.call("SET", KEYS[2], cjson.encode({ reserved = true, paid = false, payTx = "attempt:" .. ARGV[4] }))
redis.call("SADD", KEYS[4], ARGV[7])
rec.state = "reserved_unsigned"
rec.action = "payout"
rec.attemptId = ARGV[4]
rec.terms = cjson.decode(ARGV[5])
rec.slot = true
mark(rec, ARGV[3], "ok")
redis.call("SET", KEYS[1], cjson.encode(rec))
return "ok"
`;

// KEYS record, nonce, switch, escalations.
// ARGV payoutId, gen, op, attemptId, nonce, raw, hash, observedFinalCount, build, sender, owner.
// P2: the signed bytes, hash and nonce owner commit in one write that also
// requires stored next nonce == signed nonce and no unresolved owner.
export const CLAIM = LIB + `
local rec = load(KEYS[1])
local d = done(rec, ARGV[3]); if d then return d end
if not gateOpen(KEYS[3], ARGV[9]) then return "paused" end
if not fence(rec, ARGV[1], ARGV[2], ARGV[4], "reserved_unsigned", "payout") then return "stale" end
if type(rec.terms) ~= "table" or rec.terms.sender ~= ARGV[10] then return "signer_changed" end
local n = load(KEYS[2])
if type(n) ~= "table" or type(n.next) ~= "number" then return "no_nonce_record" end
if n.block then return "blocked" end
if n.owner then return "nonce_busy" end
local observed = tonumber(ARGV[8])
if not observed then return "count_unknown" end
if observed > n.next then
  n.block = { observed = observed, next = n.next, payoutId = ARGV[1] }
  redis.call("SET", KEYS[2], cjson.encode(n))
  redis.call("RPUSH", KEYS[4], cjson.encode({ kind = "relayer_nonce_ahead", relayer = KEYS[2], observed = observed, next = n.next }))
  return "blocked"
end
if observed < n.next then return "count_behind" end
if tonumber(ARGV[5]) ~= n.next then return "nonce_mismatch" end
n.owner = ARGV[11]
n.next = n.next + 1
rec.state = "signed"
rec.signed = { nonce = tonumber(ARGV[5]), raw = ARGV[6], hash = ARGV[7], sender = ARGV[10] }
rec.candidates = { ARGV[7] }
mark(rec, ARGV[3], "ok")
redis.call("SET", KEYS[2], cjson.encode(n))
redis.call("SET", KEYS[1], cjson.encode(rec))
return "ok"
`;

// KEYS record, switch, sending. ARGV payoutId, gen, op, attemptId, build, marker.
// P6 again before broadcast. Moves Signed to Broadcast unresolved, appends the
// send and adds the send authorization marker in the same write.
export const MARK_SEND = LIB + `
local rec = load(KEYS[1])
local d = done(rec, ARGV[3]); if d then return d end
if not gateOpen(KEYS[2], ARGV[5]) then return "paused" end
if not (fence(rec, ARGV[1], ARGV[2], ARGV[4], "signed", "payout")
     or fence(rec, ARGV[1], ARGV[2], ARGV[4], "broadcast_unresolved", "payout")) then return "stale" end
rec.state = "broadcast_unresolved"
if type(rec.sends) ~= "table" then rec.sends = {} end
table.insert(rec.sends, { op = ARGV[3], gen = tonumber(ARGV[2]) })
if KEYS[3] then redis.call("SADD", KEYS[3], ARGV[6]) end
mark(rec, ARGV[3], "ok")
redis.call("SET", KEYS[1], cjson.encode(rec))
return "ok"
`;

// KEYS record, switch, sending. ARGV payoutId, gen, op, attemptId, sendOp, result, build, marker.
// The send is over, so its authorization marker is always removed (drain),
// even when paused or stale. The result is appended only under the fence and
// the open switch. Append-only: it never replaces a candidate or a result.
export const RECORD_SEND_RESULT = LIB + `
if KEYS[3] then redis.call("SREM", KEYS[3], ARGV[8]) end
local rec = load(KEYS[1])
local d = done(rec, ARGV[3]); if d then return d end
if not fence(rec, ARGV[1], ARGV[2], ARGV[4], "broadcast_unresolved", "payout") then return "stale" end
if not gateOpen(KEYS[2], ARGV[7]) then return "paused" end
if type(rec.sends) ~= "table" then rec.sends = {} end
table.insert(rec.sends, { op = ARGV[5], gen = tonumber(ARGV[2]), result = ARGV[6] })
mark(rec, ARGV[3], "ok")
redis.call("SET", KEYS[1], cjson.encode(rec))
return "ok"
`;

// KEYS record, state, retry, nonce, events, switch, sending.
// ARGV payoutId, gen, op, attemptId, hash, retryMembers(json), eventMember, nonceOwner, outcome, build.
// P6: refused unless the switch is open for this build.
// P4: one write commits the terminal state, the old paid flag, removal from
// the retry set, release of the nonce owner and the pending unlock_paid event.
// outcome "settled" needs final success; "reverted" holds for reconciliation.
export const FINALIZE = LIB + `
local rec = load(KEYS[1])
local d = done(rec, ARGV[3]); if d then return d end
if not (fence(rec, ARGV[1], ARGV[2], ARGV[4], "signed", "payout")
     or fence(rec, ARGV[1], ARGV[2], ARGV[4], "broadcast_unresolved", "payout")) then return "stale" end
local known = false
for _, c in ipairs(rec.candidates or {}) do if c == ARGV[5] then known = true end end
if not known then return "unknown_hash" end
if not gateOpen(KEYS[6], ARGV[10]) then return "paused" end
for _, m in ipairs(cjson.decode(ARGV[6])) do redis.call("SREM", KEYS[3], m) end
-- A terminal payout sends no more, so any marker it left (a lost reply) is drained.
for _, m in ipairs(redis.call("SMEMBERS", KEYS[7])) do
  if string.sub(m, 1, string.len(ARGV[1]) + 1) == ARGV[1] .. "|" then redis.call("SREM", KEYS[7], m) end
end
local n = load(KEYS[4])
if type(n) == "table" and n.owner == ARGV[8] then
  n.owner = nil
  redis.call("SET", KEYS[4], cjson.encode(n))
end
if ARGV[9] == "settled" then
  rec.state = "settled"
  rec.settledHash = ARGV[5]
  redis.call("SET", KEYS[2], cjson.encode({ reserved = true, paid = true, payTx = ARGV[5] }))
  redis.call("SADD", KEYS[5], ARGV[7])
else
  rec.state = "needs_reconciliation"
  rec.reason = "final_revert:" .. ARGV[5]
end
mark(rec, ARGV[3], ARGV[9])
redis.call("SET", KEYS[1], cjson.encode(rec))
return ARGV[9]
`;

// SEND_RECHECK. KEYS switch, sending. ARGV build, marker.
// After the authorization reply, before the broadcast: if the switch closed
// meanwhile, revoke the marker and do not send.
export const SEND_RECHECK = LIB + `
-- script: SEND_RECHECK
if gateOpen(KEYS[1], ARGV[1]) then return "ok" end
redis.call("SREM", KEYS[2], ARGV[2])
return "paused"
`;

// PROGRESS. KEYS progress, switch. ARGV taskId, maxCounted, build.
// P6: a proof counts toward an unlock only while the switch is open for this
// build. A paused or mismatched switch writes nothing. Returns {before, after}.
export const PROGRESS = LIB + `
-- script: PROGRESS
if not gateOpen(KEYS[2], ARGV[3]) then return "paused" end
local before = redis.call("SCARD", KEYS[1])
if before < tonumber(ARGV[2]) then redis.call("SADD", KEYS[1], ARGV[1]) end
return { before, redis.call("SCARD", KEYS[1]) }
`;

// CLEANUP. KEYS retry, switch. ARGV build, members(json).
// Removes queue entries of a settled payout, only while the switch is open.
export const CLEANUP = LIB + `
-- script: CLEANUP
if not gateOpen(KEYS[2], ARGV[1]) then return "paused" end
for _, m in ipairs(cjson.decode(ARGV[2])) do redis.call("SREM", KEYS[1], m) end
return "ok"
`;

// EVENT_CLAIM. KEYS claim, switch. ARGV owner, ttlMs, build.
// One replayer at a time per pending paid event, and none while paused.
export const EVENT_CLAIM = LIB + `
-- script: EVENT_CLAIM
if not gateOpen(KEYS[2], ARGV[3]) then return "paused" end
if redis.call("SET", KEYS[1], ARGV[1], "NX", "PX", tonumber(ARGV[2])) then return "ok" end
return "busy"
`;

// EVENT_ACK. KEYS events, claim, switch. ARGV member, owner, build.
// Acknowledges a delivered event only for the claim owner, while open.
export const EVENT_ACK = LIB + `
-- script: EVENT_ACK
if redis.call("GET", KEYS[2]) ~= ARGV[2] then return "not_owner" end
if not gateOpen(KEYS[3], ARGV[3]) then return "paused" end
redis.call("SREM", KEYS[1], ARGV[1])
redis.call("UNLINK", KEYS[2])
return "ok"
`;

// ---------- chain side ----------

type Hex = `0x${string}`;
export type FinalEvidence = "final_success" | "final_revert" | "unresolved";

// The slice of viem's public client that P2 and P4 use.
export type EvidenceClient = {
  getTransactionReceipt(a: { hash: Hex }): Promise<{
    transactionHash: Hex; status: "success" | "reverted"; blockNumber: bigint; blockHash: Hex;
    from: Hex; logs: Array<{ address: Hex; topics: Hex[]; data: Hex }>;
  }>;
  getBlock(a: { blockTag: "finalized" } | { blockNumber: bigint }): Promise<{ number: bigint | null; hash: Hex | null }>;
  getTransactionCount(a: { address: Hex; blockTag: "finalized" }): Promise<number>;
  sendRawTransaction(a: { serializedTransaction: Hex }): Promise<Hex>;
};

// P4. Final means: the receipt's block is at or below the node's finalized
// block, and the canonical block at that number carries the receipt's block
// hash. A final success also needs the exact Transfer event for the saved terms.
// Anything missing, late, conflicting or thrown stays unresolved.
export async function readFinalEvidence(pub: EvidenceClient, hash: string, terms: PayoutTerms): Promise<FinalEvidence> {
  if (!HASH_RE.test(hash)) return "unresolved";
  try {
    const receipt = await pub.getTransactionReceipt({ hash: hash as Hex });
    if (!receipt || receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) return "unresolved";
    if (receipt.from.toLowerCase() !== terms.sender.toLowerCase()) return "unresolved";
    const finalized = await pub.getBlock({ blockTag: "finalized" });
    if (finalized.number === null || receipt.blockNumber > finalized.number) return "unresolved";
    const canonical = await pub.getBlock({ blockNumber: receipt.blockNumber });
    if (!canonical.hash || canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return "unresolved";
    if (receipt.status === "reverted") return "final_revert";
    if (receipt.status !== "success") return "unresolved";
    const matches = receipt.logs.filter((log) => {
      if (log.address.toLowerCase() !== terms.token.toLowerCase()) return false;
      try {
        const ev = decodeEventLog({ abi: erc20Abi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
        if (ev.eventName !== "Transfer") return false;
        const { from, to, value } = ev.args as { from: string; to: string; value: bigint };
        return from.toLowerCase() === terms.sender.toLowerCase() &&
          to.toLowerCase() === terms.recipient.toLowerCase() &&
          value.toString() === terms.amountUnits;
      } catch {
        return false;
      }
    });
    return matches.length === 1 ? "final_success" : "unresolved";
  } catch {
    return "unresolved";
  }
}

// The slice of viem's wallet client used to sign without sending.
export type SigningWallet = {
  client: {
    prepareTransactionRequest(a: Record<string, unknown>): Promise<Record<string, unknown>>;
    signTransaction(a: Record<string, unknown>): Promise<Hex>;
  };
  account: { address: Hex };
};

// P2: sign a transfer for an explicit nonce. Nothing is sent here.
export async function signTransfer(wallet: SigningWallet, terms: PayoutTerms, nonce: number): Promise<{ raw: Hex; hash: Hex }> {
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [terms.recipient as Hex, BigInt(terms.amountUnits)],
  });
  const request = await wallet.client.prepareTransactionRequest({
    account: wallet.account,
    to: terms.token as Hex,
    data,
    nonce,
    value: BigInt(0),
  });
  const raw = await wallet.client.signTransaction(request);
  return { raw, hash: keccak256(raw) };
}
