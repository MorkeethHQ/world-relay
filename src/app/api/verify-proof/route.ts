import { bookedPotsDepositStatus } from "@/lib/funded-pots";
import { recordProofConsent } from "@/lib/proof-consent";
import { createHash } from "node:crypto";
import { campaignIntakePaused } from "@/lib/contribution-responses";
import { ensureCompanyAppeal } from "@/lib/company-appeal";
import { recordCompanyEvidence, getCompanyCompletion } from "@/lib/company-review";
import { NextRequest, NextResponse } from "next/server";
import { getTask, submitProof, completeTask, setAttestationHash, setFollowUp, spawnRecurringTask, markSettled, markSettlementPending } from "@/lib/store";
import { boundEscrowOpen, claimTag, decidedFrom, proofWriteExpectation } from "@/lib/claim-epoch";
import { EscrowV2Status, getEscrowV2Record } from "@/lib/escrow-v2";
import { verifyProof, verifyProofConsensus, verifyProofStub } from "@/lib/verify-proof";
import { personTip } from "@/lib/proof-tip";
import type { ConsensusResult } from "@/lib/verify-proof";
import { postProofSubmitted, postVerificationResult, postFollowUpQuestion, postSettlementConfirmation, syncAndProcessMessages } from "@/lib/xmtp";
import { generateFollowUpQuestion } from "@/lib/ai-chat";
import { notifyProofSubmitted, notifyVerified, notifyFlagged, notifyPaymentReleased } from "@/lib/notifications";
import { addNotification } from "@/lib/notifications-store";
import { postAttestation } from "@/lib/attestation";
import { recordCompletion, recordFailure, getReputation, getTrustScore, getVerificationMultiplier } from "@/lib/reputation";
import { recordFavourAttempted, recordFavourCompleted, recordFavourFailed, completionPointsFor, streakBonusFor } from "@/lib/proof-of-favour";
import { getRedis } from "@/lib/redis";
import { fireWebhook } from "@/lib/webhooks";
import { releaseEscrow, resolveDon } from "@/lib/escrow";
import { broadcastEvent } from "@/lib/sse";
import { uploadProofImage } from "@/lib/image-upload";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { sanitizeInput } from "@/lib/sanitize";
import { trackEvent } from "@/lib/track";
import { checkSeedCap, recordSeededEarn } from "@/lib/seed-caps";
import { tierGateError, getUserVerificationLevel } from "@/lib/verification-tier";
import { recordCampaignCompletion } from "@/lib/campaign-unlock";
import { getCampaign } from "@/lib/campaigns";
import { isRealMoney, hasOnChainEscrow } from "@/lib/reward";
import { recordReferralActivation } from "@/lib/referral";
import { PAYOUT_WAITING_TEXT } from "@/lib/payout-waiting-text";
import { isPayoutWaiting } from "@/lib/server-payouts";
import { ownerRefusal, getAuthedAddress } from "@/lib/session";
import { hasPrivateProof } from "@/lib/task-visibility";
import { isHiddenTask, toApiTask } from "@/lib/task-serializer";
import { recordPointsOwed } from "@/lib/points-owed";
import { buildContribution, checkCompletedTask, claimCompletionSlot, recordTaskCompletion } from "@/lib/completions";
import { getPublishedCampaign, kindOfTask, recordCampaignResult, shortAddress } from "@/lib/campaign-drafts";
import { isWelcomeSourceRow } from "@/lib/welcome-shape";
import { queueHouseReview } from "@/lib/house-review";
import { isTestFixture, fixtureVerdict } from "@/lib/test-fixture";
import { releaseUncheckedProof } from "@/lib/store";
import { checkUnavailableBody, type ProofSaved } from "@/lib/check-unavailable";
import type { Task } from "@/lib/types";

// The words for a proof the checking service did not judge live in
// src/lib/check-unavailable.ts, shared with the screen.
// true: read back still held, with a proof on it. false: read back open with
// no proof. Anything else, a failed or empty cleanup included: not confirmed.
// The favour changed between the proof and its verdict. Nothing was applied,
// so nothing may be credited or released.
function verdictNotApplied() {
  return NextResponse.json({ error: "This favour changed while your proof was being checked. Nothing was applied.", code: "verdict_not_applied" }, { status: 409 });
}

function proofSavedAfterRelease(released: Task | null, wasOpen: boolean): ProofSaved {
  if (!released) return null;
  const hasProof = !!released.proofNote || !!released.proofImageUrl;
  if (wasOpen) return released.status === "open" && !released.claimant && !hasProof ? false : null;
  return released.status === "claimed" && !!released.claimant && hasProof ? true : null;
}

export const maxDuration = 60;

const RATE_LIMIT_KEY = "ratelimit:verify";

async function computeImageHash(base64: string): Promise<string> {
  const sample = base64.slice(0, 2000) + base64.slice(-2000) + base64.length.toString();
  const encoder = new TextEncoder();
  const data = encoder.encode(sample);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, "0")).join("");
}
const MAX_VERIFICATIONS_PER_HOUR = 100;

async function checkRateLimit(): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return true;

  try {
    const count = await redis.incr(RATE_LIMIT_KEY);
    if (count === 1) {
      await redis.expire(RATE_LIMIT_KEY, 3600);
    }
    return count <= MAX_VERIFICATIONS_PER_HOUR;
  } catch (err) {
    console.error("[RateLimit] Redis error, allowing request:", err);
    return true;
  }
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const MAX_BASE64_SIZE = 5 * 1024 * 1024; // 5MB per image

export async function POST(req: NextRequest) {
  // Total request body size check (20MB limit)
  const contentLength = parseInt(req.headers.get("content-length") || "0");
  if (contentLength > 20 * 1024 * 1024) {
    return NextResponse.json({ error: "Request too large" }, { status: 413 });
  }

  const ip = getClientIp(req);
  const { ok } = await rateLimit(`verify:${ip}`, 10, 60_000);
  if (!ok) {
    return NextResponse.json({ error: "Too many requests. Try again in a minute." }, { status: 429 });
  }

  const body = await req.json();
  const { taskId, proofImageBase64, lat, lng, proofVideoFrame } = body;

  // Sanitize proof note
  const proofNote = body.proofNote ? sanitizeInput(body.proofNote, 1000) : undefined;
  const ADMIN_SECRET = process.env.ADMIN_SECRET;
  const authHeader = req.headers.get("authorization") || "";
  // Demo mode only allowed outside production, or when explicitly enabled via env var
  const demoAllowed = process.env.NODE_ENV !== "production" || process.env.ALLOW_DEMO_MODE === "true";
  const demoMode = demoAllowed && authHeader === `Bearer ${ADMIN_SECRET}` && !!ADMIN_SECRET;
  const submitter = body.submitter;
  if (!submitter && !demoMode) {
    return NextResponse.json({ error: "Submitter identity required" }, { status: 401 });
  }

  // SESSION OWNERSHIP, 2026-09-20. This route WRITES POINTS: a passing verdict
  // reaches recordFavourCompleted with `submitter` as the earner. `submitter`
  // arrived off the request body with no session read anywhere in the route, so
  // anyone could earn as anybody. The gate is unconditional and does NOT honour
  // SESSION_ENFORCE, because a switch-gated invariant is the shape that let this
  // sit open (see lib/session.ownerRefusal and the 2026-09-16 ruling).
  //
  // PLACED HERE ON PURPOSE: above the verify lock, the image hash write, the blob
  // upload and the AI spend. An unauthorised POST must cost nothing and leave no
  // trace. demoMode is the one exception and is already prod-gated above: it needs
  // the admin bearer AND a non-production build or ALLOW_DEMO_MODE.
  if (!demoMode) {
    const refusal = ownerRefusal(req, submitter, Date.now());
    if (refusal) return NextResponse.json(refusal, { status: 403 });
  }

  if (body.proofConsent !== true) return NextResponse.json({ error: "Please agree to share this proof for review before sending it.", code: "proof_consent_required" }, { status: 422 });
  if (!await recordProofConsent(taskId, String(submitter))) return NextResponse.json({ error: "Proof storage is unavailable. Your proof was not sent.", code: "storage_unavailable" }, { status: 503 });

  // Prevent double-verification race condition
  const redis = getRedis();
  const verifyLock = redis && taskId ? `lock:verify:${taskId}` : null;
  if (redis && verifyLock) {
    const acquired = await redis.set(verifyLock, "1", { nx: true, px: 120000 });
    if (!acquired) {
      return NextResponse.json({ error: "Verification already in progress" }, { status: 409 });
    }
  }

  try {
  // Accept proofImages array, fall back to single proofImageBase64
  let proofImages: string[] = body.proofImages || [];
  if (proofImages.length === 0 && proofImageBase64) {
    proofImages = [proofImageBase64];
  }
  // Append video frame if provided
  if (proofVideoFrame && proofImages.length < 3) {
    proofImages.push(proofVideoFrame);
  }
  // Limit to max 3 images
  proofImages = proofImages.slice(0, 3);

  for (const img of proofImages) {
    if (img.length > MAX_BASE64_SIZE) {
      return NextResponse.json({ error: "Image too large (max 5MB)" }, { status: 413 });
    }
  }

  if (!taskId || (proofImages.length === 0 && !proofNote)) {
    return NextResponse.json({ error: "Missing taskId or proof (image or note)" }, { status: 400 });
  }

  const task = await getTask(taskId);
  if (!task || (isHiddenTask(task) && !task.welcomeFor && task.claimant?.toLowerCase() !== submitter?.toLowerCase())) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  const companyPointsReview = task.companyCampaignId && task.rewardType !== "usdc-v2";

  // A lost completion reply must be recoverable before capacity, claimant and
  // duplicate refusals. This receipt was committed with the award, never guessed.
  if (companyPointsReview && submitter) {
    try {
      const receipt = await getCompanyCompletion(taskId, submitter);
      if (receipt) return NextResponse.json({ ...receipt, recovered: true, personTip: personTip(receipt.verification, task.category), settlementNeedsReview: false });
    } catch {
      return NextResponse.json({ error: "Your previous company completion could not be checked. Please retry.", code: "company_completion_unavailable" }, { status: 503 });
    }
  }

  if (task.companyCampaignId && task.status === "open") {
    try { if (await campaignIntakePaused(task.companyCampaignId)) return NextResponse.json({ error: "The company is answering earlier work. New contributions are paused." }, { status: 409 }); }
    catch { return NextResponse.json({ error: "Campaign availability could not be checked. Please retry." }, { status: 503 }); }
  }

  // Allow direct submission from open OR claimed status
  if (task.status !== "open" && task.status !== "claimed") {
    return NextResponse.json({ error: "Task is no longer accepting submissions" }, { status: 400 });
  }
  // A restricted favour is taken with its code, through /claim, which checks
  // it. A direct proof would take it without one (FAVOUR14 round 1, finding 7).
  if (task.status === "open" && task.claimCode && body.claimCode !== task.claimCode) {
    return NextResponse.json({
      error: "Access code required",
      requiresCode: true,
      message: "Enter the access code for this favour.",
    }, { status: 403 });
  }
  // If already claimed by someone else, only that person can submit
  if (!demoMode && task.status === "claimed" && task.claimant && submitter !== task.claimant) {
    return NextResponse.json({ error: "Someone else is already working on this" }, { status: 403 });
  }
  // Can't submit proof for your own task
  if (submitter && task.poster === submitter) {
    return NextResponse.json({ error: "Can't submit proof for your own task" }, { status: 403 });
  }
  // A PER-PERSON WELCOME INSTANCE (2026-10-05) belongs to one wallet. Nobody
  // else may send a proof to it, with or without the admin bearer.
  if (task.welcomeFor && (typeof submitter !== "string" || submitter.toLowerCase() !== task.welcomeFor)) {
    return NextResponse.json({ error: "This Welcome favour belongs to someone else." }, { status: 403 });
  }
  // A SHARED WELCOME ROW takes no new person. One proof sits on a shared row at
  // a time, and a flagged one held all 8 Welcome favours on 5 Oct 2026. A new
  // person does the step on their own instance (POST /api/welcome/start). The
  // earlier person whose proof is already on the row may still send a new one.
  if (!demoMode && task.status === "open" && isWelcomeSourceRow(task)) {
    return NextResponse.json(
      { error: "Open this favour from the Welcome campaign to do it.", code: "welcome_instance_required" },
      { status: 409 },
    );
  }
  // An instance is one step of its source. Refuse a person who already has the
  // step, before the upload and the check. Fails closed like the guard below.
  if (!demoMode && task.welcomeSourceId && submitter) {
    const done = await checkCompletedTask(task.welcomeSourceId, submitter);
    if (done === "yes") {
      return NextResponse.json(
        { error: "You already completed this favour. Your points and proof are in History.", code: "already_completed" },
        { status: 409 },
      );
    }
    if (done === "unknown") {
      return NextResponse.json(
        { error: "We couldn't check whether you've already done this favour. Nothing was submitted. Please try again.", code: "completion_check_unavailable" },
        { status: 503 },
      );
    }
  }
  // ONE PASS PER PERSON on a favour many people may complete, added 2026-09-21.
  //
  // A multi-completion favour is reset to `open` on every pass with its claimant
  // cleared, so nothing stopped the same wallet completing the daily mission again
  // and again: 9 points times maxCompletions 100, bounded only by the seeded daily
  // cap. Hiding the button in the app would be a claim about the UI, not a rule, so
  // the refusal lives here. It sits before the upload and the AI call, so a repeat
  // costs nothing. It only knows passes recorded from today on: there was no record
  // of who completed a multi-completion favour before this, so there is nothing to
  // backfill from.
  //
  // FAILS CLOSED: if the record cannot be read, the submission is refused with 503
  // rather than allowed, because a guard that passes on error passes forever during
  // a persistent outage. Concurrency is covered twice: this route already holds a
  // per-task lock (lock:verify:<taskId>, SET NX) for the whole request, and every
  // credit below is gated on an atomic SADD that only one caller can win.
  if (!demoMode && task.maxCompletions > 1 && submitter) {
    const done = await checkCompletedTask(taskId, submitter);
    if (done === "yes") {
      return NextResponse.json(
        { error: "You already completed this favour. Your points and proof are in History.", code: "already_completed" },
        { status: 409 },
      );
    }
    if (done === "unknown") {
      return NextResponse.json(
        { error: "We couldn't check whether you've already done this favour. Nothing was submitted. Please try again.", code: "completion_check_unavailable" },
        { status: 503 },
      );
    }
  }
  // Escrow-v2 sequencing: work happens AFTER the money is locked. An unfunded
  // v2 task accepts no proof — otherwise a claimant can be lured into doing
  // real work against a bounty the poster never escrowed. Fail closed here,
  // not in the UI.
  if (task.rewardType === "usdc-v2" && !task.escrowTxHash) {
    return NextResponse.json({
      error: "This favour isn't funded yet. The poster must lock the USDC escrow before you start.",
    }, { status: 400 });
  }
  // Two signals, NOT one. They answer different questions and their safe defaults
  // point in OPPOSITE directions, so a single "unified funded signal" is wrong for
  // one of its two callers no matter which way it leans.
  //
  // GATE signal — deliberately LOOSE, fail-safe. "Might this task hold money?"
  // Drives the tier gate, moneyAtStake and the consensus spend. Leaning loose here
  // only ever adds protection: the worst case is gating a task that turned out to
  // be points.
  const taskIsFunded = task.onChainId !== null || !!task.escrowTxHash;

  // CREDIT signal — deliberately STRICT, fail-closed. "May I book dollars against
  // this?" Only ever used to credit reputation. Both halves are load-bearing:
  // isRealMoney rejects points tasks (whose bountyUsdc holds a POINTS value, the
  // 9060dda bug), hasOnChainEscrow rejects a truthy placeholder hash with no chain
  // backing (Inv 3). Derived from reward.ts, the single source (CLAUDE.md) —
  // an inline copy here is how the two definitions drift apart.
  const taskIsRealMoney = isRealMoney(task) && hasOnChainEscrow(task);

  // A SERVICE FAILURE IS NOT A SCORE (2026-10-05). When the check cannot run on a
  // points favour, the proof used to be stored as a "flag" with confidence 0, so
  // a person read "flagged" about a proof nothing had looked at, and a shared
  // favour was held by it. On 4 Oct the check threw on 36 of 44 claimed favours.
  // A points favour now gets no verdict at all in that case: 503, nothing scored.
  // This is POINTS ONLY. Anything that may hold money keeps the old behaviour
  // exactly: a funded proof that cannot be checked is flagged and waits, because
  // a funded favour must never be released or reopened by an outage (Inv 2).
  const pointsOnly =
    task.rewardType === "points" && !taskIsFunded && task.donOnChainId == null &&
    task.taskType !== "double-or-nothing" && !task.escrowV2Address;
  const wasOpenAtLoad = task.status === "open";
  const expectedProof = proofWriteExpectation(task);
  if (pointsOnly && !process.env.ANTHROPIC_API_KEY && process.env.NODE_ENV === "production") {
    // Nothing new has been written. An already-held favour may still carry an
    // earlier proof, so do not claim the current response is absent from it.
    return NextResponse.json(checkUnavailableBody(wasOpenAtLoad ? false : null), { status: 503 });
  }

  // The submitter's verification tier, resolved once: it must travel into the
  // store on direct submission (claimantVerification feeds the campaign-unlock
  // clean gate and the trust surface — it was silently dropped here, so unlock
  // progress could never accrue via the app's main "Do it" path), and it gates
  // the consensus spend below.
  const submitterLevel = submitter ? await getUserVerificationLevel(submitter) : null;
  const claimantLevel = (task.claimantVerification || submitterLevel) as "orb" | "device" | "wallet" | null;

  // Set claimant on first submission (replaces the claim step)
  if (task.status === "open" && submitter) {
    // Daily per-wallet cap on official (seeded) tasks — enforced here because
    // direct submission is the main acquisition path, not /claim.
    const seedCap = await checkSeedCap(task, submitter);
    if (!seedCap.allowed) {
      // The churn moment: a motivated user told to stop. Now measurable.
      trackEvent("cap_hit", { submitter: submitter || "" }).catch(() => {});
      return NextResponse.json({
        error: "Daily limit reached",
        message: seedCap.message,
        // The client turns this into a real button. Without it the most engaged
        // user in the app hits a wall with nowhere to go.
        nextAction: seedCap.nextAction ?? null,
      }, { status: 403 });
    }
    // Verification-tier gate for funded tasks. /claim enforces this, but direct
    // submission bypassed it — a wallet-level user could earn a $20 orb-only
    // bounty by skipping /claim. Only funded tasks are gated (points are not money).
    if (taskIsFunded && !demoMode) {
      const gate = await tierGateError(submitter, task.bountyUsdc);
      if (gate) {
        return NextResponse.json({
          error: "Insufficient verification level",
          required: gate.required,
          current: gate.current,
          message: `This task requires ${gate.required} verification. Your level: ${gate.current}.`,
        }, { status: 403 });
      }
    }
    task.claimant = submitter;
  }

  let locationVerified: boolean | null = null;
  let distanceKm: number | null = null;
  if (lat && lng && task.lat && task.lng) {
    distanceKm = haversineKm(Number(lat), Number(lng), task.lat, task.lng);
    locationVerified = distanceKm <= 2;
  }

  // An open favour with a funded v2/v3 escrow on it pays one wallet, read
  // from the chain. Only that wallet may take it (FAVOUR14 round 1, finding 10).
  if (task.escrowV2Version === 4) {
    const status = await bookedPotsDepositStatus(task);
    if (status !== "funded") {
      return NextResponse.json({ error: status === "closed" ? "This escrow is no longer funded." : "Payment could not be verified. Try again shortly." },
        { status: status === "closed" ? 409 : 503 });
    }
  }

  let boundPayee: string | null = null;
  if (boundEscrowOpen(task)) {
    const record = await getEscrowV2Record(taskId, task.escrowV2Address as `0x${string}`).catch(() => null);
    if (!record) return NextResponse.json({ error: "Could not check this favour's payment. Try again shortly." }, { status: 503 });
    if (record.status !== EscrowV2Status.Funded) return NextResponse.json({ error: "This escrow is no longer funded." }, { status: 409 });
    if (!submitter || record.recipient.toLowerCase() !== String(submitter).toLowerCase()) {
      return NextResponse.json({ error: "Payment locked to another helper", message: "This favour's payment is locked to the helper who first took it. It cannot pay anyone else." }, { status: 409 });
    }
    boundPayee = record.recipient;
  }

  const proofImageUrls = hasPrivateProof(task)
    ? proofImages.map((img: string) => `data:image/jpeg;base64,${img.replace(/^data:image\/\w+;base64,/, "")}`)
    : await Promise.all(proofImages.map((img: string, i: number) => uploadProofImage(img, taskId, i)));
  const savedProof = await submitProof(
    taskId,
    proofImageUrls[0] || null,
    proofNote || null,
    proofImageUrls.length > 0 ? proofImageUrls : null,
    submitter,
    claimantLevel === "orb" || claimantLevel === "device" || claimantLevel === "wallet" ? claimantLevel : null,
    { ...expectedProof, boundPayee, funding: task },
  );
  // The store refused the proof: someone else holds the favour now, or another
  // write held it. Nothing was saved, so nothing is checked, credited or paid
  // (FAVOUR12 round 2, finding 1).
  if (!savedProof) {
    return NextResponse.json({ error: "Someone else is already working on this", code: "proof_not_saved" }, { status: 409 });
  }
  let duplicateWarning: string | null = null;
  if (proofImages.length > 0 && redis && !hasPrivateProof(task) && !hasPrivateProof(savedProof)) {
    const imgHash = await computeImageHash(proofImages[0]);
    const hashKey = `proofhash:${imgHash}`;
    const existing = await redis.get<string>(hashKey);
    if (existing && existing !== taskId) {
      const earlier = await getTask(existing);
      if (earlier && !hasPrivateProof(earlier)) duplicateWarning = "This image has been used on another favour";
    }
    await redis.set(hashKey, taskId, { ex: 86400 * 30 });
  }

  // The verdict below applies only to this proof, by this person.
  // It names the claim too (FAVOUR14), and every message about it carries
  // that claim, so a late write never reaches the next helper's thread.
  const checked = decidedFrom(savedProof);
  const claim = claimTag(savedProof);
  trackEvent("proof_submitted", { taskId, submitter: submitter || "", hasImages: proofImageUrls.length > 0, bounty: task.bountyUsdc }).catch(() => {});
  // loop_start counts a favour STARTED, once. /claim already fired it for a
  // task that arrives here as `claimed` (and a failed-proof retry arrives as
  // `claimed` too), so only the direct-submission path — task still `open` at
  // load, :139 — counts here. Without this gate claim→proof counted 2 starts.
  if (task.status === "open") {
    trackEvent("loop_start", { taskId, submitter: submitter || "" }).catch(() => {});
  }
  await postProofSubmitted(taskId, claim, proofNote);

  // A private Welcome instance is one person's. The live feed reaches guests,
  // so it never carries one (FAVOUR14 round 1, finding 6).
  if (!isHiddenTask(savedProof) && !isHiddenTask(task)) await broadcastEvent("task:proof", {
    taskId,
    description: task.description.slice(0, 60),
    location: task.location,
    bountyUsdc: task.bountyUsdc,
    status: "claimed",
    agentName: task.agent?.name,
    timestamp: new Date().toISOString(),
  });

  const withinLimit = await checkRateLimit();
  const useRealVerification = !!process.env.ANTHROPIC_API_KEY && withinLimit;
  // Cost rule (Oscar, Jul 5): 3-model consensus runs ONLY where money can
  // actually move — escrow-funded tasks, and unlock-campaign tasks when the
  // claimant is Orb-verified (the unlock pays Orb only, so a non-Orb submission
  // to an unlock campaign can never move money and gets single Claude like any
  // points task). Keeps the capped OpenRouter budget ($10/mo hard limit) for
  // the verifications the pot depends on.
  const unlockCampaign = !!(task.campaignId && getCampaign(task.campaignId)?.unlock);
  const moneyAtStake = taskIsFunded || (unlockCampaign && claimantLevel === "orb");
  const useConsensus = useRealVerification && !!process.env.OPENROUTER_API_KEY && moneyAtStake;

  let result: { verdict: "pass" | "flag" | "fail"; reasoning: string; confidence: number; tip?: string; models?: Array<{ name: string; verdict: "pass" | "flag" | "fail"; confidence: number; reasoning: string }>; consensusMethod?: "majority" | "unanimous" };
  let consensusResult: ConsensusResult | null = null;
  let checkDidNotRun = false;
  // Outside production with no model key, the stand-in check. The local TEST
  // DATA fixture swaps the random one for one that does what the note asks.
  const devStandIn = () => (isTestFixture() ? fixtureVerdict(proofNote) : verifyProofStub(task.description, proofImages[0]));
  try {
    if (useConsensus) {
      consensusResult = await verifyProofConsensus(task.description, proofImages, proofNote, task.category, task.agent?.id);
      result = {
        verdict: consensusResult.verdict,
        reasoning: consensusResult.reasoning,
        confidence: consensusResult.confidence,
        tip: consensusResult.tip,
        models: consensusResult.models,
        consensusMethod: consensusResult.consensusMethod,
      };
    } else if (useRealVerification) {
      result = await verifyProof(task.description, proofImages, proofNote, task.category, task.agent?.id);
    } else {
      // No real AI verification available. Never award on a random verdict in
      // production — the stub (Math.random 70% pass) is dev-only. Unfunded/points
      // tasks flag for review too, so AI-generated proof can't earn by simply
      // exhausting the AI rate limit. (verifyProofStub stays for local testing.)
      if (taskIsFunded || process.env.NODE_ENV === "production") {
        // Reached on a points favour only when the hourly limit is spent (the
        // missing key case returned above).
        checkDidNotRun = pointsOnly;
        result = { verdict: "flag", reasoning: "AI verification unavailable - proof requires manual review.", confidence: 0 };
      } else {
        result = devStandIn();
      }
    }
  } catch (err) {
    console.error("AI verification error, falling back to safe mode:", err);
    checkDidNotRun = pointsOnly;
    if (taskIsFunded || process.env.NODE_ENV === "production") {
      result = { verdict: "flag", reasoning: "AI verification error - proof flagged for manual review.", confidence: 0 };
    } else if (pointsOnly) {
      result = { verdict: "flag", reasoning: "The check did not run.", confidence: 0 };
    } else {
      result = verifyProofStub(task.description, proofImages[0]);
    }
  }

  if (checkDidNotRun) {
    // No verdict is stored, nothing is credited, nobody is notified of a flag.
    // A favour that was open goes back to open; a person who already held it
    // keeps it, with the stale verdict removed.
    const released = await releaseUncheckedProof(taskId, wasOpenAtLoad, checked).catch((err) => { console.error(err); return null; });
    trackEvent("check_unavailable", { taskId }).catch(() => {});
    // Say where the proof is ONLY when the row that came back confirms it. A
    // cleanup that failed, or returned nothing, is "not confirmed" (null): by
    // then the proof had already been written once, so "we did not keep it"
    // would be a guess. This reports the state; it does not repair that fault.
    return NextResponse.json(checkUnavailableBody(proofSavedAfterRelease(released, wasOpenAtLoad)), { status: 503 });
  }


  // Force flag if duplicate image detected
  if (duplicateWarning && result.verdict === "pass") {
    result = { ...result, verdict: "flag", reasoning: `${result.reasoning} | WARNING: ${duplicateWarning}`, confidence: Math.min(result.confidence, 0.5) };
  }

  // Append claimant verification level and trust score to reasoning
  // What the claimant actually earned on this pass, for the result screen.
  let pointsAwarded: number | null = null;
  let streakBonusAwarded = 0;
  if (task.claimant) {
    const claimantRep = await getReputation(task.claimant);
    const claimantTrust = Math.round(getTrustScore(claimantRep) * 100);
    // claimantLevel, NOT task.claimantVerification: `task` was loaded at :138 and
    // is stale on the direct-submit path (open => the field is still null there).
    const vLevel = claimantLevel || claimantRep.verificationLevel || "wallet";
    const levelLabel = vLevel === "orb" ? "orb-level" : vLevel === "device" ? "device-level" : "wallet-level";
    const multiplier = getVerificationMultiplier(vLevel);
    const multiplierNote = multiplier > 1 ? ` (${multiplier}x multiplier)` : "";
    result = {
      ...result,
      reasoning: `${result.reasoning} | Verified by ${levelLabel} human${multiplierNote} (trust score: ${claimantTrust})`,
    };
  }

  // Company completion, its per-person slot, and response evidence commit together.
  // No reward or settlement is attempted until this transaction is confirmed.
  let companyCompletionCommitted = false;
  const cc = task.companyCampaignId ? await getPublishedCampaign(task.companyCampaignId).catch(() => null) : null;
  if (companyPointsReview && task.companyCampaignId && task.claimant && (result.verdict === "pass" || result.verdict === "fail")) {
    try {
      if (!cc) throw new Error("Company campaign could not be loaded");
      const registrationKey = createHash("sha256").update(JSON.stringify([taskId, task.claimant.toLowerCase(), proofNote || "", proofImages, result.verdict])).digest("hex");
      const receipt = await recordCompanyEvidence(task.companyCampaignId, {
        taskId, kind: kindOfTask(cc, taskId), verdict: result.verdict,
        reason: String(result.reasoning || "").split(" | ")[0].slice(0, 280),
        participant: shortAddress(task.claimant), at: new Date().toISOString(),
      }, proofNote, proofImageUrls, task.claimant, registrationKey, result, savedProof?.proofSubmissionId);
      companyCompletionCommitted = true;
      if (receipt) { pointsAwarded = receipt.pointsAwarded; streakBonusAwarded = receipt.streakBonus; }
    } catch (error) {
      console.error("[Company evidence] Registration not confirmed", error);
      return NextResponse.json({ error: "Company completion could not be confirmed. Your submission may already be saved. Retry to recover its result and points safely.", code: "company_evidence_unavailable" }, { status: 503 });
    }
  }

  const isFollowUpCandidate = result.verdict === "flag" && result.confidence >= 0.6 && result.confidence <= 0.85;

  if (isFollowUpCandidate && useRealVerification) {
    if (!companyCompletionCommitted && !(await completeTask(taskId, result, checked))) return verdictNotApplied();

    const followUpQ = await generateFollowUpQuestion(task, proofImages[0], {
      reasoning: result.reasoning,
      confidence: result.confidence,
    }).catch(() => null);

    if (followUpQ) {
      // Posted only if the store took it: while the model wrote the question,
      // the poster may have declined and another helper taken the favour
      // (FAVOUR13 review, finding 5).
      if (!(await setFollowUp(taskId, followUpQ, result.confidence, checked))) return verdictNotApplied();
      await postFollowUpQuestion(taskId, claim, followUpQ, result.confidence, checked.proofSubmissionId ?? undefined);
    } else {
      await postVerificationResult(taskId, claim, result.verdict, result.reasoning, task.bountyUsdc, result.confidence, task.rewardType);
      notifyFlagged(task.poster, task.description).catch(console.error);

      // In-app notification for flagged proof
      addNotification({
        userId: task.poster,
        type: "flagged",
        title: "Proof flagged",
        body: `A submission needs your review for "${task.description.slice(0, 40)}..."`,
        taskId,
      }).catch(console.error);
    }
  } else {
    if (!companyCompletionCommitted && !(await completeTask(taskId, result, checked))) return verdictNotApplied();
    trackEvent("verification_result", { taskId, verdict: result.verdict, confidence: result.confidence, bounty: task.bountyUsdc }).catch(() => {});
    if (result.verdict === "pass" && task.claimant) {
      trackEvent("loop_complete", { taskId, submitter: task.claimant }).catch(() => {});
    }
    await postVerificationResult(taskId, claim, result.verdict, result.reasoning, task.bountyUsdc, result.confidence, task.rewardType);

    if (result.verdict === "pass" && task.claimant) {
      notifyVerified(task.claimant, task.bountyUsdc, task.rewardType).catch(console.error);

      // In-app notification for verified proof
      addNotification({
        userId: task.claimant,
        type: "verified",
        title: "Proof verified!",
        body: task.rewardType === "points"
          ? `Your proof was accepted. ${Math.round(task.bountyUsdc)} points awarded.`
          // On "usdc" the server pays, and the next message says when: sent or waiting.
          : task.rewardType === "usdc" ? "Your proof was accepted."
          : `Your proof was accepted. $${task.bountyUsdc} USDC ready for release.`,
        taskId,
      }).catch(console.error);
    } else if (result.verdict === "flag") {
      notifyFlagged(task.poster, task.description).catch(console.error);

      addNotification({
        userId: task.poster,
        type: "flagged",
        title: "Proof flagged",
        body: `A submission needs your review for "${task.description.slice(0, 40)}..."`,
        taskId,
      }).catch(console.error);
    } else if (result.verdict === "fail" && task.claimant) {
      addNotification({
        userId: task.claimant,
        type: "proof_rejected",
        title: "Proof not accepted",
        // The AI's own tip in plain words, not a generic line (2026-09-22).
        body: `Not accepted yet: "${task.description.slice(0, 40)}...". ${personTip(result, task.category)} You can try again.`,
        taskId,
      }).catch(console.error);
    }
  }

  if (result.verdict === "flag" && companyPointsReview) {
    const flagged = await getTask(taskId);
    if (flagged) await ensureCompanyAppeal(flagged);
  }
  // A flagged Welcome instance goes to the qualified reviewers. This writes no
  // verdict and no credit (src/lib/house-review.ts). A shared house favour needs
  // no queue: the reviewers' deck finds it in the task list.
  if (result.verdict === "flag" && task.welcomeFor) {
    const flagged = await getTask(taskId);
    if (flagged) await queueHouseReview(flagged).catch(console.error);
  }

  notifyProofSubmitted(task.poster, task.description).catch(console.error);

  // In-app notification for proof submitted (always notify poster)
  addNotification({
    userId: task.poster,
    type: "proof_submitted",
    title: "Proof submitted",
    body: `Someone submitted proof for "${task.description.slice(0, 40)}..."`,
    taskId,
  }).catch(console.error);

  // THE CREDIT GATE for a favour many people may complete (2026-09-21). The
  // person's completion slot is claimed atomically HERE, before the campaign unlock
  // below (which can move real USDC), and before referral, seeded-cap and points
  // credit. A pass that does not win the slot writes no credit of any kind: a
  // concurrent duplicate ("duplicate") or an unreadable store ("unknown"). Placed
  // above the unlock on purpose, found on review: the first draft gated only the
  // points block, which runs AFTER the unlock. Single-completion favours are guarded
  // by status and claimant as before and never reach this gate.
  let creditAllowed = true;
  if (result.verdict === "pass" && task.claimant && task.maxCompletions > 1 && !demoMode && !companyCompletionCommitted) {
    const slot = await claimCompletionSlot(taskId, task.claimant);
    if (slot !== "claimed") {
      creditAllowed = false;
      console.error(`[verify-proof] completion slot ${slot} for ${task.claimant} on ${taskId}; no credit written`);
    }
  }
  // The same gate for a Welcome instance, on its SOURCE step. An instance takes
  // one reply, so the block above skips it; the slot that matters is the one on
  // the original Welcome favour, which makes a step credited once per person.
  if (result.verdict === "pass" && task.claimant && task.welcomeSourceId && !demoMode) {
    const slot = await claimCompletionSlot(task.welcomeSourceId, task.claimant);
    if (slot !== "claimed") {
      creditAllowed = false;
      console.error(`[verify-proof] welcome slot ${slot} for ${task.claimant} on ${task.welcomeSourceId}; no credit written`);
    }
  }

  // Campaign unlock: count clean (pass + Orb) completions toward the campaign
  // threshold and pay the unlock when reached. Awaited because it can move real
  // USDC; failures land in the unlock retry set drained by the reconcile cron.
  let campaignUnlockTx: string | null = null;
  if (result.verdict === "pass" && task.claimant && task.campaignId && creditAllowed) {
    // claimantVerification MUST come from claimantLevel, not the spread: `task` is
    // the :138 snapshot, still `open`, so its claimantVerification is null and the
    // clean gate (campaign-unlock.ts:139) rejected every direct submission. This is
    // why unlock:* had 0 keys in prod: the gate never passed once.
    const unlockOutcome = await recordCampaignCompletion({ ...task, claimantVerification: claimantLevel, verificationResult: result }).catch((err) => {
      console.error("[Unlock] recordCampaignCompletion failed:", err);
      return null;
    });
    campaignUnlockTx = unlockOutcome?.unlockTx ?? null;
    if (campaignUnlockTx && task.claimant) {
      notifyPaymentReleased(task.claimant, getCampaign(task.campaignId)?.unlock?.unlockAmount || 0).catch(console.error);
      addNotification({
        userId: task.claimant,
        type: "payment_released",
        title: "Campaign unlock!",
        body: `You completed the campaign clean — USDC sent to your wallet.`,
        taskId,
      }).catch(console.error);
    }
  }

  if (task.claimant && creditAllowed) {
    if (result.verdict === "pass") {
      // Referral activation: the invitee's first clean completion pays the
      // referrer (points only, once, capped — see src/lib/referral.ts).
      recordReferralActivation(task.claimant).catch(console.error);
      // Count this earn against the claimant's daily seeded-task cap.
      recordSeededEarn(task, task.claimant).catch(console.error);
      // Award attempt and completion points only on a passing verdict.
      if (!companyCompletionCommitted) {
        await recordFavourAttempted(task.claimant).catch((err) => {
          console.error(`[verify-proof] attempt count not written for ${task.claimant} on ${taskId}:`, err);
        });
      }
      // claimantLevel, NOT the stale task.claimantVerification: passing the stale
      // null left rep.verificationLevel at "wallet" for every Orb human (live: 0 of
      // 33 correct), so getTrustScore withheld the orb +0.3 and mis-sorted the
      // leaderboard. Existing rows need a backfill; this only fixes writes from now.
      // taskIsRealMoney, NOT taskIsFunded: only a verified on-chain escrow may be
      // booked as dollars. See the two-signal note at the top of this route.
      //
      // ESCROW-V2 EXCEPTION: a v2 task books NOTHING here. Its bounty is
      // dollars (so crediting it as points would inflate totalPointsEarned by
      // the dollar amount), and the dollars only exist for the claimant once
      // the poster's release tx lands — both recordCompletion (usdc=true) and
      // recordFavourCompleted fire in /api/escrow-v2 verify-released, after
      // the chain shows Released. AI pass here = "proof verified, awaiting
      // poster release", tracked via markSettlementPending below.
      if (task.rewardType !== "usdc-v2" && !companyCompletionCommitted) {
        // A points writer can throw ("points system busy": the wallet lock fails
        // closed). The favour is already complete and its slot taken, so a throw
        // here used to abort the request: no History row and a refused retry
        // (FAVOUR11 cold review, finding 9). Now the History row below is still
        // written, no points are claimed, and the pass is listed as owed.
        try {
          await recordCompletion(task.claimant, task.bountyUsdc, result.confidence, claimantLevel || undefined, taskIsRealMoney);
          const claimantRep2 = await getReputation(task.claimant);
          // Honest pricing: a points task pays exactly its advertised bounty.
          const completion = completionPointsFor(task.rewardType, task.bountyUsdc);
          await recordFavourCompleted(task.claimant, claimantRep2.currentStreak, completion);
          // Reported back so the pass screen can show the EXACT number written,
          // rather than re-deriving the advertised bounty and quietly dropping the
          // streak bonus. Same two pure functions the writer uses, same inputs, in
          // the same request, so the screen and the stored record cannot disagree.
          pointsAwarded = completion + streakBonusFor(claimantRep2.currentStreak);
          streakBonusAwarded = streakBonusFor(claimantRep2.currentStreak);
        } catch (err) {
          pointsAwarded = null;
          streakBonusAwarded = 0;
          await recordPointsOwed({ wallet: task.claimant, taskId, reason: String((err as Error)?.message ?? err) });
        }
      }
    } else if (result.verdict === "fail") {
      recordFailure(task.claimant).catch(console.error);
      recordFavourFailed(task.claimant).catch(console.error);
    }
  }

  // The durable record of this pass, for the person who made it: what they did,
  // what they earned, and where their proof lives. Written from values this request
  // already holds (proofImageUrls, proofNote), because completeTask above has just
  // wiped them from a multi-completion task. Awaited rather than fire-and-forget:
  // the result screen and History read it straight after this response, and a
  // record that lands later would show a mission as still to do.
  // A COMPANY CAMPAIGN PIECE: the company sees what was accepted or rejected and
  // why (FAVOUR-COMPANY-JOURNEY-2026-09-21). Recorded for a credited pass and for a
  // fail; a flag is still under review, so it waits for its verdict. Display only,
  // no credit: the points for a pass are written above like any points favour, and
  // nothing here reads or writes money.
  if (task.companyCampaignId && task.claimant && (result.verdict === "fail" || (result.verdict === "pass" && creditAllowed))) {
    const campaignResult = {
      taskId,
      kind: cc ? kindOfTask(cc, taskId) : null,
      verdict: result.verdict,
      reason: String(result.reasoning || "").split(" | ")[0].slice(0, 280),
      participant: shortAddress(task.claimant),
      at: new Date().toISOString(),
    };
    await recordCampaignResult(task.companyCampaignId, campaignResult).catch(console.error);
  }

  if (result.verdict === "pass" && task.claimant && creditAllowed && !companyCompletionCommitted) {
    await recordTaskCompletion(
      task.claimant,
      buildContribution({
        taskId,
        description: task.description,
        points: pointsAwarded ?? 0,
        streakBonus: streakBonusAwarded,
        proofImageUrl: proofImageUrls[0] ?? null,
        proofNote: proofNote ?? null,
        campaignId: task.campaignId ?? task.companyCampaignId ?? null,
        campaignLabel: cc ? `${cc.company} campaign` : null,
        now: Date.now(),
      }),
    ).catch(console.error);
  }

  // Auto-release escrow (payment is the priority). A funded pass must either
  // release cleanly or clearly surface for manual review - never silent limbo.
  let escrowReleaseTxHash: string | null = null;
  let settlementNeedsReview = false;
  let payoutWaiting = false;
  if (result.verdict === "pass" && taskIsFunded) {
    // Only an on-chain escrow id can be released on-chain. releaseEscrow returns
    // a hash ONLY when the payout forward is confirmed (see escrow.ts); a null
    // means settlement did not complete and is retryable.
    if (task.onChainId !== null) {
      escrowReleaseTxHash = await releaseEscrow(task.onChainId, task.claimant).catch((err) => {
        console.error("[Escrow] Auto-release failed:", err);
        return null;
      });
    }
    if (escrowReleaseTxHash) {
      // Payout confirmed on-chain: record the forward tx and clear pending flag.
      await markSettled(taskId, escrowReleaseTxHash).catch(console.error);
      postSettlementConfirmation(taskId, claim, task.bountyUsdc, escrowReleaseTxHash).catch(console.error);
      if (task.claimant) {
        notifyPaymentReleased(task.claimant, task.bountyUsdc).catch(console.error);
        addNotification({
          userId: task.claimant,
          type: "payment_released",
          title: "Payment released!",
          body: `$${task.bountyUsdc} USDC sent to your wallet.`,
          taskId,
        }).catch(console.error);
      }
    } else if (task.rewardType === "usdc-v2") {
      // Escrow-v2: there is no server-side release AT ALL — the contract's
      // release() is funder-only (`NotFunder`), so a verified pass waits for
      // the POSTER's own signed release tx. pendingRelease keeps the task from
      // reading as paid; the poster gets a confirm-and-release prompt, the
      // claimant an honest "verified, awaiting release" status.
      await markSettlementPending(taskId).catch(console.error);
      addNotification({
        userId: task.poster,
        type: "flagged",
        title: "Proof verified — release the payment",
        body: `The proof for "${task.description.slice(0, 40)}..." passed verification. Confirm completion to release the $${task.bountyUsdc} USDC escrow.`,
        taskId,
      }).catch(console.error);
      if (task.claimant) {
        addNotification({
          userId: task.claimant,
          type: "verified",
          title: "Proof verified!",
          body: `Your proof passed. The $${task.bountyUsdc} USDC releases when the poster confirms — auto-refund protection ends at the escrow deadline.`,
          taskId,
        }).catch(console.error);
      }
    } else if (await isPayoutWaiting(task)) {
      // Payouts are paused. Nothing failed: the hourly job sends it once they open.
      payoutWaiting = true;
      await markSettlementPending(taskId).catch(console.error);
      if (task.claimant) {
        addNotification({ userId: task.claimant, type: "verified", title: "Payment waiting", body: PAYOUT_WAITING_TEXT, taskId }).catch(console.error);
      }
    } else {
      // Funded pass with no confirmed settlement: mark pending so the task never
      // reads as paid, and the reconciliation cron can find and retry it.
      settlementNeedsReview = true;
      await markSettlementPending(taskId).catch(console.error);
      console.error(`[Escrow] Funded pass for task ${taskId} did not settle (onChainId=${task.onChainId}), flagging for manual review`);
      notifyFlagged(task.poster, task.description).catch(console.error);
      addNotification({
        userId: task.poster,
        type: "flagged",
        title: "Payment needs review",
        body: `Verified proof for "${task.description.slice(0, 40)}..." could not auto-release payment. Manual review needed.`,
        taskId,
      }).catch(console.error);
      if (task.claimant) {
        addNotification({
          userId: task.claimant,
          type: "flagged",
          title: "Payment pending review",
          body: `Your proof for "${task.description.slice(0, 40)}..." passed but payment is pending manual review.`,
          taskId,
        }).catch(console.error);
      }
    }
  }

  // On-chain attestation (non-critical, after payment)
  let attestationTxHash: string | null = null;
  const attestationTask = !hasPrivateProof(task) && (result.verdict === "pass" || result.verdict === "flag") ? await getTask(taskId) : null;
  if (attestationTask && !hasPrivateProof(attestationTask) && (result.verdict === "pass" || result.verdict === "flag")) {
    attestationTxHash = await postAttestation(
      taskId,
      task.description,
      (proofImages[0] || proofNote || "").slice(0, 100),
      result.verdict,
      result.confidence
    ).catch(() => null);
    if (attestationTxHash) {
      await setAttestationHash(taskId, attestationTxHash);
    }
  }

  // Auto-resolve Double-or-Nothing when task has DON on-chain ID
  let donResolveTxHash: string | null = null;
  if (task.taskType === "double-or-nothing" && task.donOnChainId !== null) {
    const verified = result.verdict === "pass";
    donResolveTxHash = await resolveDon(task.donOnChainId, verified).catch((err) => {
      console.error("[DoN] Auto-resolve failed:", err);
      return null;
    });
    if (donResolveTxHash) {
      const winner = verified ? "runner" : "poster";
      postSettlementConfirmation(taskId, claim, task.bountyUsdc * 2, donResolveTxHash).catch(console.error);
    } else if (verified && task.claimant && await isPayoutWaiting(task)) {
      payoutWaiting = true;
      addNotification({ userId: task.claimant, type: "verified", title: "Payment waiting", body: PAYOUT_WAITING_TEXT, taskId }).catch(console.error);
    }
  }

  // Spawn next recurring task if applicable
  let nextRecurringTaskId: string | null = null;
  if (result.verdict === "pass") {
    const updatedTask = await getTask(taskId);
    if (updatedTask?.recurring) {
      const next = await spawnRecurringTask(updatedTask);
      if (next) nextRecurringTaskId = next.id;
    }
  }

  // Fire webhook callback if registered
  const finalTask = await getTask(taskId);
  if (finalTask) {
    fireWebhook(finalTask).catch(console.error);
  }

  if (finalTask && !isHiddenTask(task) && !isHiddenTask(finalTask)) await broadcastEvent("task:verified", {
    taskId,
    description: task.description.slice(0, 60),
    location: task.location,
    bountyUsdc: task.bountyUsdc,
    status: finalTask?.status || "completed",
    agentName: task.agent?.name,
    verdict: result.verdict,
    confidence: result.confidence,
    timestamp: new Date().toISOString(),
  });

  syncAndProcessMessages().catch(console.error);

  // The allow list, seen by the session's wallet. Never the stored row: it
  // holds callbackUrl, claimCode, the poster's wallet and the exact spot, and a
  // failed proof has already dropped the submitter from the party (finding 7).
  const apiTask = finalTask ? toApiTask(finalTask, getAuthedAddress(req, Date.now())) : null;
  // The distance to the exact spot is for a party only. A stranger who chooses
  // the coordinates could place the spot from a few replies, to 10 metres
  // (FAVOUR12 round 2, finding 6).
  const isParty = !!apiTask && (apiTask.isClaimant || apiTask.isOwnTask);

  return NextResponse.json({
    taskId,
    verification: result,
    // What the person reads when it did not pass (null on a pass).
    personTip: personTip(result, task.category),
    consensus: consensusResult
      ? {
          models: consensusResult.models,
          consensusMethod: consensusResult.consensusMethod,
        }
      : null,
    attestationTxHash,
    escrowReleaseTxHash,
    settlementNeedsReview,
    payoutWaiting,
    donResolveTxHash,
    locationVerified,
    pointsAwarded,
    streakBonus: streakBonusAwarded,
    distanceKm: distanceKm !== null && isParty ? Math.round(distanceKm * 100) / 100 : null,
    nextRecurringTaskId,
    task: apiTask,
  });
  } finally {
    if (redis && verifyLock) {
      await redis.del(verifyLock).catch(console.error);
    }
  }
}
