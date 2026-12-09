export type TaskStatus = "open" | "claimed" | "completed" | "failed" | "expired" | "cancelled";

export type TaskCategory = "photo" | "delivery" | "check-in" | "custom" | "feedback" | "review" | "social" | "errand";

export type TaskType = "standard" | "double-or-nothing";

// "usdc" is the LEGACY rail (retired proxy escrow, custody closed — see
// src/lib/custody.ts). "usdc-v2" is the FavourEscrowV2 rail: demand-gated,
// poster-funded at claimant-accept, dark unless ESCROW_V2_ENABLED=1.
export type RewardType = "usdc" | "points" | "usdc-v2";

export type ModelVerdict = {
  name: string;
  verdict: "pass" | "flag" | "fail";
  confidence: number;
  reasoning: string;
};

export type VerificationResult = {
  verdict: "pass" | "flag" | "fail";
  reasoning: string;
  confidence: number;
  models?: ModelVerdict[];
  consensusMethod?: "majority" | "unanimous";
  tip?: string; // to the person, display only (lib/verify-proof personTip)
};

export type AgentInfo = {
  id: string;
  name: string;
  icon: string;
  color: string;
  verificationPrompt?: string;
  personality?: string;
};

export type AiFollowUp = {
  question: string;
  status: "pending" | "resolved";
  initialConfidence: number;
};

export type RecurringConfig = {
  intervalHours: number;
  totalRuns: number;
  completedRuns: number;
  parentTaskId: string | null;
};

export type Task = {
  id: string;
  poster: string;
  claimant: string | null;
  category: TaskCategory;
  // Optional link to a Campaign (see lib/campaigns.ts). When set, the task only
  // shows up under that campaign. Absent on standalone tasks and legacy data.
  campaignId?: string;
  // A company's POINTS-ONLY campaign (lib/campaign-drafts.ts), published by the
  // company from its own plan. Deliberately a DIFFERENT field from campaignId:
  // campaignId is what campaign-unlock.ts reads to pay USDC, and a company
  // campaign's pool is only proposed, so its pieces must never reach that path.
  companyCampaignId?: string;
  description: string;
  location: string;
  lat: number | null;
  lng: number | null;
  bountyUsdc: number;
  deadline: string;
  status: TaskStatus;
  proofSubmissionId?: string;
  proofImageUrl: string | null;
  proofImages: string[] | null;
  proofNote: string | null;
  verificationResult: VerificationResult | null;
  humanReview?: { caseId: string; outcome: "cleared"; at: string };
  attestationTxHash: string | null;
  agent: AgentInfo | null;
  aiFollowUp: AiFollowUp | null;
  recurring: RecurringConfig | null;
  callbackUrl: string | null;
  onChainId: number | null;
  escrowTxHash: string | null;
  claimCode: string | null;
  taskType: TaskType;
  rewardType: RewardType;
  donOnChainId: number | null;
  donStakeTxHash: string | null;
  claimantVerification?: "orb" | "device" | "wallet" | null;
  // When the current claimant took the favour. Their thread starts here.
  claimedAt?: string | null;
  // ONE CLAIM EPOCH (FAVOUR14). Each claim gets an id. Proofs, decisions,
  // messages and a prepared payment carry it, and anything naming another
  // claim is refused. Null when nobody holds the favour, or on a claim made
  // before this field existed (a legacy claim).
  claimId?: string | null;
  /** Set only on newly created USDC favours. The first claim consumes it. */
  firstClaimAvailable?: boolean;
  /** Changes when the current proof is cleared while its helper stays. */
  proofResetId?: string;
  // A FavourPots payment the poster started for this claim. While it is set
  // for the current claim, no decline moves the favour to another helper.
  paymentClaim?: { claimId: string | null; recipient: string; proofSubmissionId?: string; at: number } | null;
  requiresClaim: boolean;
  // Settlement tracking. pendingRelease=true means the proof verified (pass) but
  // the USDC payout has NOT been confirmed on-chain yet — the task is done but not
  // paid, and the reconciliation cron (/api/cron/reconcile-settlements) will retry.
  // settlementTx is the confirmed forward tx hash once the payout lands.
  pendingRelease: boolean;
  settlementTx?: string | null;
  // FavourEscrowV2 rail (rewardType "usdc-v2") — set ONLY by the server after
  // an on-chain verification, never from client input:
  // escrowV2Address/Version PIN the contract this task was funded on, so the
  // task keeps resolving against it even after ESCROW_V2_CONTRACT moves to a
  // newer deployment (versioned replaceability — see src/lib/escrow-v2.ts).
  // The fund tx lives in escrowTxHash, the release tx in settlementTx, and a
  // refund tx here. All three are receipt-verified before storage.
  escrowV2Address?: string | null;
  escrowV2Version?: number | null;
  escrowV2PaidUsdc?: number | null;
  escrowV2RefundTx?: string | null;
  maxCompletions: number;
  completionCount: number;
  createdAt: string;
  // MODERATION (R16, 2026-09-25). Set ONLY by the operator, by hand, through
  // scripts/hide-item.mjs. No API route writes it. A hidden task stays in the
  // store as history and leaves every public surface (isPublicTask). Hiding is
  // never deleting.
  hiddenAt?: string | null;
  hiddenReason?: string | null;
  // A PER-PERSON WELCOME INSTANCE (2026-10-05, src/lib/welcome-journey.ts). On
  // 5 Oct all 8 Welcome rows on production were held "claimed" by one person's
  // flagged proof each, so no new person could do any of them. A Welcome step is
  // now done on a private copy of its source row: welcomeSourceId is the id of
  // the original Welcome task (never changed, never reopened by this), and
  // welcomeFor is the lowercased wallet the copy belongs to. An instance takes
  // one reply, pays points only, is never listed with the shared tasks, and only
  // its owner may submit to it. Set only by ensureWelcomeInstance, never from a
  // request body.
  welcomeSourceId?: string;
  welcomeFor?: string;
  // The outcome of the last human review of a flagged Welcome instance that was
  // NOT accepted (src/lib/house-review.ts). Shown to the owner only.
  welcomeReviewNote?: { outcome: "upheld"; at: string; reasons: string[] } | null;
};
