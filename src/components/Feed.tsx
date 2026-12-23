"use client";

import { Fragment, useState, useEffect, useCallback, useRef, useMemo, useLayoutEffect } from "react";
import dynamic from "next/dynamic";
import { FavourSetupStart } from "@/components/FavourSetupStart";
import { EMPTY_FAVOUR_SETUP, favourSetupTarget, openSetupDraft, setupDraftForOwner, type FavourSetupDraft, type FavourSetupKind } from "@/lib/favour-setup";
import { ProofMediaPicker } from "@/components/ProofMediaPicker";
import type { ProofMedia } from "@/lib/proof-media";
import { proofMediaScope, proofMediaForScope, makeProofPrecheckIdentity, currentProofPrecheck, startProofPrecheck, type ProofPrecheckState } from "@/lib/proof-precheck";
import { MiniKit } from "@worldcoin/minikit-js";
import type { Task, AgentInfo } from "@/lib/types";
import {
  Button,
  Typography,
  Spinner,
  Skeleton,
  SkeletonTypography,
  TopBar,
  Pill,
  TextArea,
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogClose,
  CircularIcon,
  LiveFeedback,
} from "@worldcoin/mini-apps-ui-kit-react";

function isMiniKit(): boolean {
  try { return typeof window !== "undefined" && MiniKit.isInstalled(); } catch { return false; }
}
import { VerificationBadge, RequiredTierBadge } from "@/components/VerificationBadge";
import { encodeCreateTask, encodeClaimTask, encodeReleasePayment, encodeUniswapSwap, readTaskCount, readUsdcBalance, RELAY_ESCROW_ADDRESS, type SwapToken } from "@/lib/contracts";
import { CUSTODY_RETIRED } from "@/lib/custody";
import { SWAP_ENABLED } from "@/lib/contracts";
import { hapticSuccess, hapticError, hapticTap, hapticHeavy, hapticMedium, hapticSelection, shareTask } from "@/lib/minikit-helpers";
import { TASK_TEMPLATES } from "@/lib/agents";
import { POST_TEMPLATES, QUICK_IDEAS, MIN_DESCRIPTION_LENGTH, isTemplateCopy } from "@/lib/post-templates";
import { useWorldUsers, displayName } from "@/hooks/useWorldUser";
import { getCampaigns, type Campaign } from "@/lib/campaigns";
import { CampaignPage, FeaturedCampaignBanner } from "@/components/CampaignPage";
import { PollsFeed } from "@/components/Polls";
import {
  isBoardVisible,
  isStale as isStaleFavour,
  boardCountLabel,
  rankBoard,
  curateBoard,
  haversineKm,
  pickStarterFavour,
  pickDailyMission,
  leadWithDoable,
  pickProofStrip,
} from "@/lib/board-rank";
import { JuryMode, type JuryCard } from "@/components/JuryMode";

import type { JuryDayView } from "@/lib/jury-game";
import { ForCompaniesView, CompanyTrust, ProductLine, CampaignDraftForm, CampaignDraftList, CompanyCampaignCard, CompanyCampaignView } from "@/components/CompanyCampaign";
import { pickCampaignToDo, rankCampaignCards } from "@/lib/company-door";
import type { CampaignDraft, PublicCompanyCampaign, PieceKind } from "@/lib/campaign-draft-shape";
import { PIECE_LABEL, PIECE_ASK, PIECE_PROOF_HINT, PIECE_KINDS } from "@/lib/campaign-draft-shape";
import { PENDING_LAUNCH_KEY, PENDING_PIECE_KEY } from "@/components/Onboarding";
import { DailyMissionCard, DailyMissionDoneCard } from "@/components/MissionCard";
import type { Contribution } from "@/lib/completions";
import { PENDING_MISSION_KEY } from "@/components/Onboarding";
import { trackFunnelEvent } from "@/lib/funnel-events";
import { authorLabel } from "@/lib/authorship";
import { CampaignStageCards, WelcomeCampaignView, TokenLaunchPreviewView } from "@/components/CampaignFrontDoor";
import { WeeklyCampaign } from "@/components/WeeklyCampaign";
import { pickCampaignStage } from "@/lib/campaign-stage";
import { isWelcomeSourceRow, WELCOME_CAMPAIGN_ID, type WelcomeStepView, type WelcomeView } from "@/lib/welcome-shape";
import { reviewPathFor } from "@/lib/review-path";
import { CHECK_UNAVAILABLE_ERROR, TRY_AGAIN_LINE, proofKeptLabel, proofKeptLine, readProofSaved, type ProofSaved } from "@/lib/check-unavailable";
import { reviewEntryFor, type ReviewEntry } from "@/lib/review-entry";
import { isCampaignRunning } from "@/lib/campaigns";
import { ProjectReviewCampaign } from "@/components/ProjectReviewCampaign";
import { PROJECT_PROOF_ENTRY, isProjectProofEntry } from "@/lib/project-review-campaign";
import { PENDING_WELCOME_KEY } from "@/components/Onboarding";
import { threadSpeaker } from "@/lib/thread";
import { PAYOUT_WAITING_TEXT } from "@/lib/payout-waiting-text";
import { closedMoney, simplePaymentStep, type ChainEscrow } from "@/lib/simple-payment";
import { worldAppUrl } from "@/lib/world-app-link";

// Fire-and-forget telemetry. The event name must be in CLIENT_EVENTS in
// /api/track, which is an allowlist because that route is public.
//
// The .catch() here is DELIBERATE and is the opposite of the error-swallowing bug
// fixed elsewhere today. Swallowing is wrong in a probe that concludes an absence
// (a failed query silently becomes "nothing found"). It is right here: analytics
// must never break a user mid-post, and nothing reads the return value. Telemetry
// that can throw is worse than no telemetry.
function trackClientEvent(event: string, data?: Record<string, number | string>): void {
  fetch("/api/track", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event, data: data ?? {} }),
  }).catch(() => {});
}

// Example favour shown when the board is empty — teaches the shape before
// asking anyone to post or judge.
const EXAMPLE_FAVOUR = {
  description: "Share one honest opinion about a product you used this week. Write 2–3 sentences in the proof note.",
  location: "Online",
  reward: "5 pts",
  steps: ["Tap a favour below (or post your own)", "Do what it asks", "Submit a photo or note as proof", "AI checks it — points land when it passes"],
};

function StarterFavourBanner({
  task,
  onStart,
  onDismiss,
}: {
  task: Task;
  onStart: () => void;
  onDismiss: () => void;
}) {
  const needsPhoto = tierRequiresPhoto(task.category);
  return (
    <div className="mx-6 mt-4 rounded-2xl border-2 border-gray-900 bg-white overflow-hidden animate-[fadeSlideIn_0.4s_ease-out]">
      <div className="px-4 pt-4 pb-3 border-b border-gray-100">
        <span className="text-[10px] font-bold uppercase tracking-widest text-gray-900">Start here</span>
        <p className="text-[13px] text-gray-500 mt-1 leading-relaxed">
          {needsPhoto
            ? "Do this task, snap a photo, submit — takes about 5 min."
            : "Answer in your own words — no photo needed, about 2 min."}
        </p>
      </div>
      <div className="px-4 py-3 flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-gray-100 flex items-center justify-center text-gray-500 shrink-0">
          <CategoryIcon category={task.category} size={18} />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-[15px] font-medium leading-snug text-gray-900 line-clamp-3">{task.description}</p>
          <p className="text-xs text-gray-400 mt-1.5">{task.location}</p>
        </div>
        <span className="text-sm font-bold text-gray-900 shrink-0">{rewardLabel(task)}</span>
      </div>
      <div className="px-4 pb-4 flex flex-col gap-2">
        <Button fullWidth variant="primary" size="lg" onClick={onStart}>
          Start this favour
        </Button>
        <button
          type="button"
          onClick={onDismiss}
          className="text-[12px] font-medium text-gray-400 hover:text-gray-700 transition-colors py-1"
        >
          Browse all favours instead
        </button>
      </div>
    </div>
  );
}

// THE DAILY MISSION, the first thing on the first screen (Oscar 2026-09-20:
// "Make the first screen a rotating daily mission and completed proof-image strip;
// creation stays secondary").
//
// The probe that produced this: a stranger saw four onboarding screens, then a
// generic "what made you laugh" starter, then text-only cards, while the favour
// that says what this app is for, OpenClaw's "what does today smell like where you
// are?", sat below the fold, and 29 real proof photographs sat buried in completed
// history. Both facts were true of the deployed build.
//
// The strip is REAL completed proofs and nothing else. It is evidence that people
// did this, so a placeholder or a stock image in it would be a lie about use.
// pickProofStrip excludes dev_/demo_/e2e_ identities for the same reason.
// It renders nothing at all when there are no real proofs, rather than degrading
// into decoration.
function EmptyBoardTeach({ onPost }: { onPost: () => void }) {
  return (
    <div className="flex flex-col gap-4 px-6 py-8 animate-[fadeSlideIn_0.4s_ease-out]">
      <div>
        <p className="text-[15px] font-semibold text-gray-900">This is a favour</p>
        <p className="text-[13px] text-gray-500 mt-1 leading-relaxed">
          Someone asks for a small real-world task. You do it, send proof, and earn points when it passes.
        </p>
      </div>
      <div className="rounded-2xl p-4 flex flex-col gap-3 bg-white border border-gray-200">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-gray-100 flex items-center justify-center text-gray-500 shrink-0">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            </svg>
          </div>
          <div className="flex-1 min-w-0">
            <span className="text-[10px] font-bold uppercase tracking-wide text-gray-400 bg-gray-100 rounded px-1.5 py-0.5">Example</span>
            <p className="text-[15px] font-medium leading-snug text-gray-900 mt-2">{EXAMPLE_FAVOUR.description}</p>
            <p className="text-xs text-gray-400 mt-1.5">{EXAMPLE_FAVOUR.location}</p>
          </div>
          <span className="text-sm font-bold text-gray-900 shrink-0">{EXAMPLE_FAVOUR.reward}</span>
        </div>
        <ol className="space-y-1.5 border-t border-gray-100 pt-3">
          {EXAMPLE_FAVOUR.steps.map((step, i) => (
            <li key={i} className="flex items-start gap-2 text-[12px] text-gray-500">
              <span className="shrink-0 w-4 h-4 rounded-full bg-gray-100 flex items-center justify-center text-[9px] font-bold text-gray-500">{i + 1}</span>
              {step}
            </li>
          ))}
        </ol>
      </div>
      <Button fullWidth variant="primary" size="lg" onClick={onPost}>
        Post a favour (about 1 min)
      </Button>
      <p className="text-[12px] text-gray-400 text-center leading-relaxed">
        Points favours are free to post. Or check back soon — new favours land twice a day.
      </p>
    </div>
  );
}

function extractTxHash(result: unknown): string | null {
  if (typeof result !== "object" || result === null) return null;
  const r = result as Record<string, unknown>;
  if ("userOpHash" in r && r.userOpHash) return String(r.userOpHash);
  if ("transactionHash" in r && r.transactionHash) return String(r.transactionHash);
  return null;
}

const TaskMap = dynamic(() => import("./TaskMap").then((m) => m.TaskMap), { ssr: false });

function timeLeft(deadline: string): string {
  const ms = new Date(deadline).getTime() - Date.now();
  if (ms <= 0) return "expired";
  const hours = Math.floor(ms / 3600_000);
  const mins = Math.floor((ms % 3600_000) / 60_000);
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function shortId(id: string): string {
  return displayName(id);
}

function timeAgo(dateStr: string): string {
  const ms = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatDistance(km: number): string {
  if (km < 1) return `${Math.round(km * 1000)}m away`;
  if (km < 10) return `${km.toFixed(1)}km away`;
  return `${Math.round(km)}km away`;
}

// Remote/online favours have no physical place, so distance is meaningless —
// never show "you're 10757km away" for them (Oscar live-test Jul 8). Covers the
// online-post default ("Online") plus the agent/campaign variants.
function isRemoteLocation(loc?: string | null): boolean {
  if (!loc) return true;
  const l = loc.trim().toLowerCase();
  return l === "online" || l === "remote" || l === "anywhere" || l === "worldwide" || l.startsWith("any ");
}

// Delegates to the canonical reward formatter so points/money never drift.
function rewardLabel(task: Task): string {
  return rewardAmountLabel(task);
}

function proofInstructions(task: Task): { short: string; steps: string[]; tip: string } {
  const cat = task.category || "custom";
  const hasLocation = !!(task.lat && task.lng);

  switch (cat) {
    case "review":
      return {
        short: "Try it and share your honest review",
        steps: [
          "Experience the place, product, or service",
          "Take a photo showing you were there",
          "Write your honest review in the proof note",
        ],
        tip: "Real opinions win. Include both what you liked and what could be better.",
      };
    case "social":
      return {
        short: "Post on social media and screenshot it",
        steps: [
          "Read what the poster wants you to share",
          "Create your post on X, Instagram, or TikTok",
          "Screenshot your published post as proof",
        ],
        tip: "Make sure your post is public and the screenshot shows it's live.",
      };
    case "errand":
      return {
        short: "Complete the errand and photo the result",
        steps: [
          "Read exactly what needs to be done",
          hasLocation ? `Head to ${task.location}` : "Go to the specified location",
          "Complete the task and photograph the result",
        ],
        tip: "Photo proof of the completed errand is required. Show the end result clearly.",
      };
    case "photo":
      return {
        short: "Take a photo at the location",
        steps: [
          hasLocation ? `Go to ${task.location}` : "Go to the specified location",
          "Take a clear photo showing what was requested",
          "Submit with any relevant notes",
        ],
        tip: hasLocation ? "Your location is verified. Submit from near the task location." : "Include clear visual proof.",
      };
    case "check-in":
      return {
        short: "Visit and confirm in person",
        steps: [
          hasLocation ? `Go to ${task.location}` : "Go to the specified location",
          "Take a photo proving you were there",
          "Submit with any relevant notes",
        ],
        tip: hasLocation ? "Your location is verified. Be at the spot when you submit." : "Photo proof of your visit is required.",
      };
    case "delivery":
      return {
        short: "Complete delivery and photograph",
        steps: [
          "Pick up or complete the delivery",
          "Take a photo of the completed delivery",
          "Submit proof showing completion",
        ],
        tip: "Include a clear photo of the delivered item at its destination.",
      };
    case "feedback":
      return {
        short: "Share your honest feedback",
        steps: [
          "Read the description carefully",
          "Write detailed, honest feedback",
          "Submit your response",
        ],
        tip: "Be specific. Longer, thoughtful responses score higher.",
      };
    default:
      return {
        short: "Complete the task and submit proof",
        steps: [
          "Read the task description carefully",
          "Complete what's asked and gather proof",
          "Submit a photo or detailed note",
        ],
        tip: hasLocation ? "Submit from near the task location for faster verification." : "Include clear proof of completion.",
      };
  }
}

import { CategoryIcon } from "@/components/CategoryIcon";
import { RewardBadge } from "@/components/RewardBadge";
import { LivenessStrip } from "@/components/LivenessStrip";
import { rewardAmountLabel, isRealMoney, isFunded, fundingRewardPoints } from "@/lib/reward";

type TaskTier = "quick" | "medium" | "effort";

function getTaskTier(category: string): TaskTier {
  if (category === "feedback" || category === "social") return "quick";
  if (category === "review" || category === "custom" || category === "check-in") return "medium";
  return "effort";
}

const TIER_CONFIG: Record<TaskTier, { label: string; color: string; bg: string; time: string }> = {
  quick: { label: "Quick", color: "text-green-700", bg: "bg-green-50 border-green-200", time: "~2 min" },
  medium: { label: "Medium", color: "text-blue-700", bg: "bg-blue-50 border-blue-200", time: "~10 min" },
  effort: { label: "Full effort", color: "text-orange-700", bg: "bg-orange-50 border-orange-200", time: "30+ min" },
};

function tierRequiresPhoto(category: string): boolean {
  return ["photo", "delivery", "errand", "check-in"].includes(category);
}

function SkeletonCard() {
  return (
    <div className="rounded-2xl p-4 flex flex-col gap-3 bg-white border border-gray-200">
      <div className="flex items-start gap-1.5">
        <Skeleton width={20} height={20} />
        <div className="flex-1 flex flex-col gap-1.5">
          <SkeletonTypography variant="body" level={2} />
          <SkeletonTypography variant="body" level={2} />
        </div>
      </div>
      <div className="flex items-center gap-1.5">
        <Skeleton width={12} height={12} />
        <Skeleton width={112} height={12} />
        <Skeleton width={48} height={12} />
      </div>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Skeleton width={56} height={24} />
          <Skeleton width={80} height={24} />
        </div>
        <Skeleton width={64} height={40} />
      </div>
    </div>
  );
}

function useUserLocation() {
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  useEffect(() => {
    if (typeof window === "undefined" || !navigator.geolocation) return;
    // Reuse a recent grant so returning users aren't re-prompted for location on
    // every sign-in (Oscar live-test Jul 8). The World App webview does not cache
    // the geolocation permission per-origin the way a normal browser does, so each
    // getCurrentPosition call re-triggers the prompt. Cache the last fix for 24h.
    const CACHE_KEY = "favour_geo";
    const MAX_AGE_MS = 24 * 3600_000;
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (raw) {
        const c = JSON.parse(raw);
        if (c && typeof c.lat === "number" && typeof c.lng === "number" && Date.now() - c.ts < MAX_AGE_MS) {
          setCoords({ lat: c.lat, lng: c.lng });
          return;
        }
      }
    } catch { /* corrupt cache — fall through to a fresh fix */ }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const c = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        setCoords(c);
        try { localStorage.setItem(CACHE_KEY, JSON.stringify({ ...c, ts: Date.now() })); } catch { /* storage full/blocked — coords still set in memory */ }
      },
      () => {},
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }, []);
  return coords;
}

type Tab = "available" | "polls" | "mine" | "completed";

const RELAY_BOT_ADDRESS = "0x1101158041fd96f21cbcbb0e752a9a2303e6d70e";

export function Feed({ userId, verificationLevel, onLogout, onReauth }: { userId: string | null; verificationLevel?: string | null; onLogout?: () => void; onReauth?: () => void }) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [view, setView] = useState<"setup" | "board" | "post" | "proof" | "detail" | "campaign" | "jury" | "launch" | "drafts" | "company" | "companies" | "welcome" | "demo" | "project-reviews">("board");
  // The views share the window scroll. Setup and the form it opens start at the top.
  useLayoutEffect(() => {
    if (view === "setup" || view === "post" || view === "launch" || view === "project-reviews") window.scrollTo(0, 0);
  }, [view]);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('companyPlan') === 'repeat') setView('launch');
  }, []);
  const [companyCampaignId, setCompanyCampaignId] = useState<string | null>(null);
  useEffect(() => {
    const sync = () => {
      const query = new URLSearchParams(window.location.search);
      if (query.get("campaign") === "project-reviews") setView("project-reviews");
      else if (query.get("campaign") === "welcome") setView("welcome");
      else if (query.get("campaign") === "token-plan") setView("demo");
      else if (query.get("campaign")?.startsWith("draft_")) { setCompanyCampaignId(query.get("campaign")); setView("company"); }
      else setView("board");
    };
    sync();window.addEventListener("popstate",sync);
    return () => window.removeEventListener("popstate",sync);
  }, []);

  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const [projectProofNote, setProjectProofNote] = useState("");
  const [linkedTaskError, setLinkedTaskError] = useState<string | null>(null);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("task");
    if (!id) return;
    let live = true;
    fetch(`/api/tasks/${encodeURIComponent(id)}`, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("unavailable");
        return response.json();
      })
      .then((data) => {
        if (!live) return;
        if (!data.task) throw new Error("unavailable");
        setSelectedTask(data.task as Task);
        setView("detail");
      })
      .catch(() => { if (live) setLinkedTaskError("This favour is no longer available. Explore campaigns to find another one."); });
    return () => { live = false; };
  }, []);
  const [tab, setTab] = useState<Tab>("available");
  const [tabDirection, setTabDirection] = useState<"left" | "right">("right");
  // Next keeps this component mounted when Discover targets the current route.
  // Dismiss its internal proof/detail view as well as changing the URL.
  useEffect(() => {
    const discover = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== "/") return;
      window.history.replaceState(null, "", "/");
      setSelectedTask(null);
      setCompanyCampaignId(null);
      setTab("available");
      setView("board");
    };
    window.addEventListener("favour:nav-reselect", discover);
    return () => window.removeEventListener("favour:nav-reselect", discover);
  }, []);

  // Direction-aware tab switch so content phases in from the correct side (World App style)
  const changeTab = (next: Tab) => {
    const order: Tab[] = ["available", "polls", "completed"];
    setTabDirection(order.indexOf(next) >= order.indexOf(tab) ? "right" : "left");
    setTab(next);
  };
  const [mapMode, setMapMode] = useState(false);
  const [upgradePrompt, setUpgradePrompt] = useState<{ required: string; current: string } | null>(null);
  const [claimTxSuccess, setClaimTxSuccess] = useState<{ hash: string; taskId: string } | null>(null);
  const [claimTxError, setClaimTxError] = useState<{ message: string; taskId: string; retry: () => void } | null>(null);
  const [newTaskToast, setNewTaskToast] = useState<{ count: number; visible: boolean }>({ count: 0, visible: false });
  const [statusToast, setStatusToast] = useState<{ message: string; color: string; visible: boolean }>({ message: "", color: "", visible: false });
  const [changedTaskIds, setChangedTaskIds] = useState<Set<string>>(new Set());
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState(false);
  const [claimConfirmTask, setClaimConfirmTask] = useState<Task | null>(null);
  const [claimSuccessTask, setClaimSuccessTask] = useState<Task | null>(null);
  const [claimCodeTask, setClaimCodeTask] = useState<Task | null>(null);
  const [claimCodeInput, setClaimCodeInput] = useState("");
  const [claimCodeError, setClaimCodeError] = useState<string | null>(null);
  const [pullDistance, setPullDistance] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [showCreateNudge, setShowCreateNudge] = useState(false);
  const [showFirstRunCoach, setShowFirstRunCoach] = useState(false);
  const [postQuickTemplate, setPostQuickTemplate] = useState<number | null>(null);
  const [postPaid, setPostPaid] = useState(false);
  const [setupState, setSetupState] = useState<{ owner: string | null; draft: FavourSetupDraft }>(() => ({ owner: userId, draft: { ...EMPTY_FAVOUR_SETUP } }));
  const setupDraft = setupDraftForOwner(setupState, userId);
  const [setupLaunch, setSetupLaunch] = useState<{ owner: string | null; kind: FavourSetupKind; ask: string } | null>(null);
  const activeSetup = setupLaunch?.owner === userId ? setupLaunch : null;
  const updateSetupAsk = useCallback((ask: string) => setSetupState(previous => {
    const draft = setupDraftForOwner(previous, userId);
    return previous.owner === userId && draft.ask === ask ? previous : { owner: userId, draft: { ...draft, ask } };
  }), [userId]);
  const openSetup = (kind: FavourSetupKind | null) => {
    setSetupState(previous => ({ owner: userId, draft: openSetupDraft(previous, userId, kind) }));
    setSetupLaunch(null); setView("setup");
  };
  useEffect(() => { if (view === "board") setSetupLaunch(null); }, [view]);
  const prevCompletedCount = useRef(0);
  const touchStartY = useRef(0);
  const isPulling = useRef(false);
  const feedContainerRef = useRef<HTMLDivElement>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const sseRef = useRef<EventSource | null>(null);
  const sseReconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const knownTaskIds = useRef<Set<string>>(new Set());
  const prevTaskStatuses = useRef<Map<string, string>>(new Map());
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feedTopRef = useRef<HTMLDivElement>(null);
  const userLocation = useUserLocation();

  const allAddresses = useMemo(() => [...new Set(tasks.flatMap(t => [t.poster, t.claimant].filter(Boolean) as string[]))], [tasks]);
  useWorldUsers(allAddresses);

  const fetchTasks = useCallback(async () => {
    try {
      const res = await fetch("/api/tasks");
      const data = await res.json();
      const incoming: Task[] = data.tasks;

      // Detect genuinely new task IDs
      if (knownTaskIds.current.size > 0) {
        const newIds = incoming.filter((t) => !knownTaskIds.current.has(t.id));
        if (newIds.length > 0) {
          // Clear any existing dismiss timer
          if (toastTimer.current) clearTimeout(toastTimer.current);
          setNewTaskToast({ count: newIds.length, visible: true });
          toastTimer.current = setTimeout(() => {
            setNewTaskToast((prev) => ({ ...prev, visible: false }));
          }, 3000);
        }
      }

      // Detect status changes (open->claimed, claimed->completed)
      if (prevTaskStatuses.current.size > 0) {
        const changed: string[] = [];
        let statusMsg = "";
        let statusColor = "";

        for (const task of incoming) {
          const prevStatus = prevTaskStatuses.current.get(task.id);
          if (prevStatus && prevStatus !== task.status) {
            changed.push(task.id);
            if (prevStatus === "open" && task.status === "claimed") {
              statusMsg = `In progress: "${task.description.slice(0, 40)}${task.description.length > 40 ? "..." : ""}"`;
              statusColor = "text-yellow-600";
            } else if (prevStatus === "claimed" && task.status === "completed") {
              statusMsg = `Favour completed: "${task.description.slice(0, 40)}${task.description.length > 40 ? "..." : ""}"`;

              statusColor = "text-green-600";
            }
          }
        }

        if (changed.length > 0) {
          setChangedTaskIds(new Set(changed));
          setTimeout(() => setChangedTaskIds(new Set()), 2000);
        }

        if (statusMsg) {
          if (statusToastTimer.current) clearTimeout(statusToastTimer.current);
          setStatusToast({ message: statusMsg, color: statusColor, visible: true });
          statusToastTimer.current = setTimeout(() => {
            setStatusToast((prev) => ({ ...prev, visible: false }));
          }, 4000);
        }
      }

      // Update the known set and previous statuses
      knownTaskIds.current = new Set(incoming.map((t) => t.id));
      prevTaskStatuses.current = new Map(incoming.map((t) => [t.id, t.status]));
      setTasks(incoming);
      setFetchError(false);
      setLoading(false);
    } catch {
      setFetchError(true);
      setLoading(false);
    }
  }, []);

  // Debounced fetchTasks: at most once every 2s even if multiple SSE events fire
  const fetchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debouncedFetchTasks = useCallback(() => {
    if (fetchDebounceRef.current) return;
    fetchTasks();
    fetchDebounceRef.current = setTimeout(() => {
      fetchDebounceRef.current = null;
    }, 2000);
  }, [fetchTasks]);

  useEffect(() => {
    fetchTasks();

    // World App keeps the mini-app webview alive in the background, so without
    // this the board shows whatever was loaded last session until the user
    // pulls to refresh. Refetch every time the app comes back to foreground.
    const onVisible = () => {
      if (document.visibilityState === "visible") debouncedFetchTasks();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      if (toastTimer.current) clearTimeout(toastTimer.current);
      if (statusToastTimer.current) clearTimeout(statusToastTimer.current);
      if (fetchDebounceRef.current) clearTimeout(fetchDebounceRef.current);
    };
  }, [fetchTasks, debouncedFetchTasks]);

  // First-run coach: one screen that explains the favour loop before REAL OR NOT.
  useEffect(() => {
    if (view !== "board" || loading) return;
    try {
      if (localStorage.getItem("relay_first_run_coach_dismissed") === "true") return;
      setShowFirstRunCoach(true);
    } catch {}
  }, [view, loading]);

  // Loop funnel: arrive — once per device, when the board first renders.
  useEffect(() => {
    if (view !== "board" || loading) return;
    try {
      if (localStorage.getItem("favour_loop_arrived")) return;
      localStorage.setItem("favour_loop_arrived", "true");
      trackClientEvent("loop_arrive");
    } catch {
      trackClientEvent("loop_arrive");
    }
  }, [view, loading]);

  const dismissFirstRunCoach = () => {
    try { localStorage.setItem("relay_first_run_coach_dismissed", "true"); } catch {}
    setShowFirstRunCoach(false);
  };

  // SSE: real-time refresh trigger (only in board view)
  useEffect(() => {
    if (view !== "board") {
      // Clean up if we leave board view
      if (sseRef.current) {
        sseRef.current.close();
        sseRef.current = null;
        setSseConnected(false);
      }
      return;
    }

    function connect() {
      if (sseRef.current) {
        sseRef.current.close();
      }
      const es = new EventSource("/api/events");
      sseRef.current = es;

      es.onopen = () => {
        setSseConnected(true);
      };

      es.onmessage = () => {
        // Any message (including unnamed events) triggers a debounced refresh
        debouncedFetchTasks();
      };

      // Listen for all named task events as refresh signals
      // Using debouncedFetchTasks so rapid SSE bursts collapse into one fetch
      const eventTypes = ["task:created", "task:claimed", "task:proof", "task:verified", "task:completed", "task:failed"];
      for (const type of eventTypes) {
        es.addEventListener(type, () => {
          debouncedFetchTasks();
        });
      }

      es.onerror = () => {
        setSseConnected(false);
        es.close();
        sseRef.current = null;
        // Reconnect after 5 seconds
        sseReconnectTimer.current = setTimeout(() => {
          connect();
        }, 5000);
      };
    }

    connect();

    return () => {
      if (sseRef.current) {
        sseRef.current.close();
        sseRef.current = null;
      }
      if (sseReconnectTimer.current) {
        clearTimeout(sseReconnectTimer.current);
        sseReconnectTimer.current = null;
      }
      setSseConnected(false);
    };
  }, [view, debouncedFetchTasks]);

  useEffect(() => {
    if (isMiniKit()) {
      setNotificationsEnabled(true);
    }
  }, []);

  const PULL_THRESHOLD = 60;

  // Pull-to-refresh must gate on the ACTUAL scroll position. The feed scrolls the
  // window/document, not feedContainerRef (that div never scrolls, so its
  // scrollTop was permanently 0 — the "only pull at the very top" guard never
  // engaged, and every upward swipe inflated the pull spacer a few px and
  // re-rendered the whole feed mid-gesture: the "items move a little on scroll"
  // bug). Read window.scrollY so the gesture only starts when genuinely at the top.
  const isAtTop = () => (typeof window === "undefined" ? true : window.scrollY <= 0);

  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    if (!isAtTop()) return;
    touchStartY.current = e.touches[0].clientY;
    isPulling.current = true;
  }, []);

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    if (!isPulling.current || isRefreshing) return;
    if (!isAtTop()) {
      isPulling.current = false;
      setPullDistance(0);
      return;
    }
    const delta = e.touches[0].clientY - touchStartY.current;
    if (delta > 0) {
      setPullDistance(Math.min(delta * 0.5, 100));
    }
  }, [isRefreshing]);

  const handleTouchEnd = useCallback(async () => {
    if (!isPulling.current) return;
    isPulling.current = false;
    if (pullDistance >= PULL_THRESHOLD && !isRefreshing) {
      setIsRefreshing(true);
      setPullDistance(PULL_THRESHOLD * 0.5);
      await fetchTasks();
      setIsRefreshing(false);
    }
    setPullDistance(0);
  }, [pullDistance, isRefreshing, fetchTasks]);

  // Board visibility, ranking, and curation are rules, not vibes: the logic and
  // its constants live in src/lib/board-rank.ts (documented in BOARD-RULES.md,
  // guarded by src/__tests__/board-rank.test.ts).
  const filtered = useMemo(() => {
    const now = Date.now();
    if (tab === "available") {
      const visible = tasks.filter((t) => isBoardVisible(t, userId, now));
      return curateBoard(rankBoard(visible, { userId, userLocation, now }), userId, now);
    }
    return tasks.filter((t) => {
      if (t.status === "expired") return false;
      if (t.status === "cancelled") return false;
      if (t.status === "open" && new Date(t.deadline).getTime() < now) return false;
      if (tab === "mine") return t.poster === userId || t.claimant === userId;
      if (tab === "completed") return t.status === "completed";
      return true;
    });
  }, [tasks, tab, userLocation, userId]);

  // The mission is chosen for the UTC day, so it is the same favour for everyone on
  // earth today (see R13 in board-rank.ts). It can be null when nothing signature
  // is open, and then the board leads as it did before.
  // The signed-in person's own completions (session-only, see /api/me/contributions).
  // A favour many people may complete is wiped after every pass, so the task list
  // alone cannot say "you already did this". Refetched when a proof screen closes.
  const [contributions, setContributions] = useState<Contribution[]>([]);
  const [contribRefresh, setContribRefresh] = useState(0);
  useEffect(() => {
    if (!userId || !/^0x[0-9a-fA-F]{40}$/.test(userId)) { setContributions([]); return; }
    let live = true;
    fetch("/api/me/contributions", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live) setContributions(Array.isArray(d?.contributions) ? d.contributions : []); })
      .catch(() => {});
    return () => { live = false; };
  }, [userId, contribRefresh]);
  // Browser back from a project proof skips leaveProof, so re-read the person's
  // contributions there: an accepted review must not reopen its form.
  useEffect(() => {
    const pop = () => { if (new URLSearchParams(window.location.search).get("campaign") === "project-reviews") setContribRefresh((n) => n + 1); };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const completedIds = useMemo(() => new Set(contributions.map((c) => c.taskId)), [contributions]);

  // The signed-in person's own company campaign drafts (session-only, private).
  const [drafts, setDrafts] = useState<CampaignDraft[]>([]);
  const [justSavedDraft, setJustSavedDraft] = useState<string | null>(null);
  const [draftsKey, setDraftsKey] = useState(0);
  useEffect(() => {
    if (!userId || !/^0x[0-9a-fA-F]{40}$/.test(userId)) { setDrafts([]); return; }
    let live = true;
    fetch("/api/campaigns/drafts", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live) setDrafts(Array.isArray(d?.drafts) ? d.drafts : []); })
      .catch(() => {});
    return () => { live = false; };
  }, [userId, draftsKey]);

  // REAL published company campaigns (points only). Only what a company actually
  // published; the explanatory example card is never one of these.
  const [companyCampaigns, setCompanyCampaigns] = useState<PublicCompanyCampaign[]>([]);
  const pieceToDo = useMemo(() => pickCampaignToDo(companyCampaigns, tasks, completedIds), [companyCampaigns, tasks, completedIds]);
  // R16 (BOARD-RULES.md): only a campaign that may lead sits above the favours.
  // Every other campaign that is not hidden goes below the list, still labelled.
  const campaignCards = useMemo(() => rankCampaignCards(companyCampaigns, tasks, completedIds), [companyCampaigns, tasks, completedIds]);
  useEffect(() => {
    let live = true;
    fetch("/api/campaigns/company", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live) setCompanyCampaigns(Array.isArray(d?.campaigns) ? d.campaigns : []); })
      .catch(() => {});
    return () => { live = false; };
  }, [draftsKey]);

  // THE WELCOME JOURNEY (R19, 2026-10-05). GET /api/welcome returns the original
  // Welcome favours with THIS person's own state on each, read from the session.
  // A step is done on a per-person instance (POST /api/welcome/start), so someone
  // else's flagged proof can never take it.
  const [welcome, setWelcome] = useState<WelcomeView | null>(null);
  const [welcomeLoading, setWelcomeLoading] = useState(true);
  const [welcomeKey, setWelcomeKey] = useState(0);
  const [welcomeBusy, setWelcomeBusy] = useState<string | null>(null);
  const [welcomeError, setWelcomeError] = useState<string | null>(null);
  // Where the proof screen returns to: the Welcome list when it was opened there.
  const [proofFrom, setProofFrom] = useState<"board" | "welcome" | "project-reviews">("board");
  useEffect(() => {
    let live = true;
    setWelcomeLoading(true);
    fetch("/api/welcome", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live) setWelcome(d?.welcome ?? null); })
      .catch(() => { if (live) setWelcome(null); })
      .finally(() => { if (live) setWelcomeLoading(false); });
    return () => { live = false; };
  }, [userId, welcomeKey]);
  const campaignStage = useMemo(() => pickCampaignStage({ welcome, company: pieceToDo }), [welcome, pieceToDo]);
  const walletUser = !!userId && /^0x[0-9a-fA-F]{40}$/.test(userId);

  const startWelcomeStep = useCallback(async (sourceTaskId: string) => {
    if (!userId) return;
    setWelcomeBusy(sourceTaskId);
    setWelcomeError(null);
    const send = () => fetch("/api/welcome/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: userId, sourceTaskId }),
    });
    try {
      let res = await send();
      if ((res.status === 401 || res.status === 403) && onReauth) {
        const peek = await res.clone().json().catch(() => ({} as Record<string, unknown>));
        if (peek.code === "reauth_required") { await onReauth(); res = await send(); }
      }
      const data = await res.json().catch(() => ({} as Record<string, unknown>));
      if (!res.ok || !data.task) {
        // The server's own words: it knows whether this is done, or needs World App.
        setWelcomeError(typeof data.error === "string" ? data.error : "This Welcome favour could not be opened. Nothing was changed.");
        setWelcomeKey((n) => n + 1);
        setView("welcome");
        return;
      }
      hapticTap();
      trackClientEvent("loop_start_intent");
      setSelectedTask(data.task as Task);
      setProofFrom("welcome");
      setView("proof");
    } catch {
      setWelcomeError("Network error. Nothing was changed. Try again.");
      setView("welcome");
    } finally {
      setWelcomeBusy(null);
    }
  }, [userId, onReauth]);

  // A signed-out visitor who tapped "Plan a campaign" on the first screen went
  // through terms and sign-in first. Land them on the form they asked for.
  useEffect(() => {
    if (!userId) return;
    try {
      if (localStorage.getItem(PENDING_LAUNCH_KEY)) {
        localStorage.removeItem(PENDING_LAUNCH_KEY);
        setView("launch");
      }
      // "Start the Welcome favours" tapped signed out (R19): open the list.
      if (localStorage.getItem(PENDING_WELCOME_KEY)) {
        localStorage.removeItem(PENDING_WELCOME_KEY);
        setView("welcome");
      }
      // The same for "Do a piece and earn": land on the campaign they picked.
      const piece = localStorage.getItem(PENDING_PIECE_KEY);
      if (piece) {
        localStorage.removeItem(PENDING_PIECE_KEY);
        setCompanyCampaignId(piece);
        setView("company");
      }
    } catch {}
  }, [userId]);

  // REVIEW SUPPLY IN THE FEED (FAVOUR-FEED-CONTRIBUTIONS-2026-09-21). Real proofs
  // people submitted and that are waiting for a verdict, from the same deck REAL OR
  // NOT judges. Nothing here is seeded or invented: an empty deck renders nothing.
  // Issued ONCE per board visit and handed to JuryMode, because GET /api/jury
  // issues cards and stores their answers; fetching again on open would issue a
  // second deck for one visit.
  const [reviewDeck, setReviewDeck] = useState<JuryCard[]>([]);
  // REAL proofs waiting, from the server. Never the deck's length: the deck can
  // hold AI-made decoys, and no public count may include one.
  const [reviewWaiting, setReviewWaiting] = useState(0);
  // Flagged proofs waiting for a human decision, and this person's graded
  // record, both from the server (GET /api/jury/record). Counts only.
  const [reviewFlagged, setReviewFlagged] = useState(0);
  const [reviewRecord, setReviewRecord] = useState<{ judged: number; correct: number } | null>(null);
  // Today's verdict count and streak for the jury game card (lib/jury-day.ts).
  const [juryDay, setJuryDay] = useState<JuryDayView | null>(null);
  const [reviewDeckKey, setReviewDeckKey] = useState(0);
  useEffect(() => {
    // A preview identity has no record to read. The card does not use these
    // values for one (reviewEntryFor answers from walletUser first).
    if (!userId || !/^0x[0-9a-fA-F]{40}$/.test(userId)) return;
    let live = true;
    fetch("/api/jury/record", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!live || !d) return;
        setReviewFlagged(typeof d.flaggedWaiting === "number" ? d.flaggedWaiting : 0);
        setReviewRecord(d.record && typeof d.record.judged === "number" ? d.record : null);
        setJuryDay(d.day && typeof d.day.today === "number" ? d.day : null);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [userId, reviewDeckKey]);
  useEffect(() => {
    if (!userId || !/^0x[0-9a-fA-F]{40}$/.test(userId)) { setReviewDeck([]); return; }
    let live = true;
    fetch(`/api/jury?address=${encodeURIComponent(userId)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      // A PRACTICE deck earns nothing, so it must not sit in the feed under
      // "Review a proof, earn points". Only a live deck is shown there.
      .then((d) => {
        if (!live) return;
        setReviewDeck(!d?.practice && Array.isArray(d?.cards) ? d.cards : []);
        setReviewWaiting(!d?.practice && typeof d?.waiting === "number" ? d.waiting : 0);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [userId, reviewDeckKey]);

  const dailyMission = useMemo(() => {
    if (tab !== "available") return null;
    return pickDailyMission(tasks, new Date().toISOString().slice(0, 10), userId);
  }, [tab, tasks, userId]);

  // Today's mission, already done by this person. It stops being an action and
  // becomes a result: the done card replaces the mission card, and the favour is
  // taken off the board below as well.
  const missionDone = useMemo(() => {
    if (!dailyMission || !completedIds.has(dailyMission.id)) return null;
    return contributions.find((c) => c.taskId === dailyMission.id) ?? null;
  }, [dailyMission, completedIds, contributions]);

  const missionProofs = useMemo(() => (dailyMission ? pickProofStrip(tasks) : []), [dailyMission, tasks]);

  // THE MISSION CARD IS THE COACH, so the first-run coach stands down as soon as
  // it renders. Without this the coach flag stays true for a new person forever
  // unless they tap the mission itself: everything gated on !showFirstRunCoach
  // stays hidden, including REAL OR NOT, which is the app's most-used action at
  // 2,738 lifetime verdicts, and the board's open/verified/paid-out line. Found
  // by reading the rendered screen at 390 px, where REAL OR NOT had no bounding
  // box at all, and not by reading the condition.
  useEffect(() => {
    if (!dailyMission || !showFirstRunCoach) return;
    try { localStorage.setItem("relay_first_run_coach_dismissed", "true"); } catch {}
    setShowFirstRunCoach(false);
  }, [dailyMission, showFirstRunCoach]);

  const starterFavour = useMemo(() => {
    if (!showFirstRunCoach || tab !== "available") return null;
    // Never two "start here" cards. When the mission card renders, it IS the one
    // next action, and a second suggestion underneath it is a second decision to
    // make before doing anything.
    if (dailyMission) return null;
    return pickStarterFavour(tasks, userId, Date.now(), completedIds);
  }, [showFirstRunCoach, tab, tasks, userId, dailyMission, completedIds]);

  const boardTasks = useMemo(() => {
    const lead = starterFavour ?? dailyMission;
    // A favour this person already passed is not an active choice for them.
    // R16: the first card is one this viewer can actually do.
    return leadWithDoable(
      filtered.filter((t) => !completedIds.has(t.id) && (!lead || t.id !== lead.id)),
      userId,
      completedIds,
    );
  }, [filtered, starterFavour, dailyMission, completedIds, userId]);

  const openProof = useCallback((task: Task) => {
    // An original Welcome favour is never done on the shared row (R19).
    if (task.status === "open" && isWelcomeSourceRow(task)) { startWelcomeStep(task.id); return; }
    hapticTap();
    trackClientEvent("loop_start_intent");
    setSelectedTask(task);
    setProofFrom("board");
    setView("proof");
  }, [startWelcomeStep]);

  const startFavour = useCallback((task: Task) => {
    try { localStorage.setItem("relay_first_run_coach_dismissed", "true"); } catch {}
    setShowFirstRunCoach(false);
    openProof(task);
  }, [openProof]);

  // A signed-out visitor who tapped the mission teaser has now agreed to the
  // terms and signed in. Open that favour once, if it is still open today.
  // Read and cleared on first load, so it can never fire twice.
  const pendingMissionChecked = useRef(false);
  useEffect(() => {
    if (pendingMissionChecked.current || loading || !userId) return;
    pendingMissionChecked.current = true;
    let pending: { id?: string; date?: string } | null = null;
    try {
      pending = JSON.parse(localStorage.getItem(PENDING_MISSION_KEY) || "null");
      localStorage.removeItem(PENDING_MISSION_KEY);
    } catch {}
    if (!pending?.id || pending.date !== new Date().toISOString().slice(0, 10)) return;
    const task = tasks.find((t) => t.id === pending!.id && t.status === "open" && t.rewardType === "points" && t.poster !== userId);
    if (task) {
      // Funnel step 4: the mission a first-time visitor tapped before signing in
      // is now open in front of them. This is the end of the first-visit path.
      trackFunnelEvent("mission_started");
      startFavour(task);
    }
  }, [loading, userId, tasks, startFavour]);

  // Freshness for returning users: remember when this device last saw the board,
  // then flag open favours posted since then so a returning user immediately sees
  // the app moved while they were away (the main "it's alive" signal). The
  // reference time is captured once on mount and held for the session; the stored
  // value is advanced to now so the NEXT return compares against this visit.
  const freshSince = useRef<number | null>(null);
  const [freshReady, setFreshReady] = useState(false);
  useEffect(() => {
    try {
      const stored = localStorage.getItem("favour_last_visit");
      freshSince.current = stored ? Number(stored) : null;
      localStorage.setItem("favour_last_visit", String(Date.now()));
    } catch {}
    setFreshReady(true);
  }, []);
  const freshIds = useMemo(() => {
    const since = freshSince.current;
    if (!freshReady || !since) return new Set<string>();
    return new Set(
      filtered
        .filter((t) => t.status === "open" && new Date(t.createdAt).getTime() > since)
        .map((t) => t.id)
    );
  }, [filtered, freshReady]);

  const [heroVisible, setHeroVisible] = useState(true);
  const { myTaskCount, completedByClaiming, totalEarned, totalPosted, totalClaimed } = useMemo(() => {
    const myTasks = tasks.filter(t => t.poster === userId || t.claimant === userId);
    const completed = tasks.filter(t => t.claimant === userId && t.status === "completed");
    return {
      myTaskCount: myTasks.length,
      completedByClaiming: completed,
      totalEarned: completed.reduce((sum, t) => sum + (t.rewardType !== "points" && t.escrowTxHash ? t.bountyUsdc : 0), 0),
      totalPosted: tasks.filter(t => t.poster === userId).length,
      totalClaimed: tasks.filter(t => t.claimant === userId).length,
    };
  }, [tasks, userId]);

  // Detect first-time completion and show "create a task" nudge
  useEffect(() => {
    const currentCount = completedByClaiming.length;
    if (prevCompletedCount.current === 0 && currentCount > 0 && totalPosted === 0) {
      setShowCreateNudge(true);
    }
    prevCompletedCount.current = currentCount;
  }, [completedByClaiming.length, totalPosted]);

  const executeClaimTask = useCallback(async (task: Task, claimCode?: string): Promise<string | null> => {
    if (task.taskType === "double-or-nothing" || task.donOnChainId != null) {
      setClaimTxError({ message: "New betting claims are closed. Existing participants can still finish their favour.", taskId: task.id, retry: () => {} });
      return "New betting claims are closed.";
    }
    try {
      hapticTap();
      setClaimTxError(null);
      setClaimTxSuccess(null);

      try {
        if (isMiniKit() && RELAY_ESCROW_ADDRESS && task.onChainId !== null) {
          const txPayload = encodeClaimTask(task.onChainId);
          if (txPayload) {
            const txResult = await MiniKit.sendTransaction(txPayload);
            if (!txResult) {
              setClaimTxError({ message: "On-chain claim failed. Please try again.", taskId: task.id, retry: () => {} });
              hapticError();
              return "On-chain claim failed. Please try again.";
            }
          }
        }
      } catch (err) {
        if (isMiniKit()) {
          setClaimTxError({ message: err instanceof Error ? err.message : "Transaction failed. Please try again.", taskId: task.id, retry: () => {} });
          hapticError();
          return err instanceof Error ? err.message : "Transaction failed. Please try again.";
        }
      }

      const send = () => fetch(`/api/tasks/${task.id}/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claimant: userId, claimCode }),
      });
      let res = await send();
      if ((res.status === 401 || res.status === 403) && onReauth) {
        const peek = await res.clone().json().catch(() => ({} as Record<string, unknown>));
        if (peek.code === "reauth_required") { await onReauth(); res = await send(); }
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (err.requiresCode) {
          setClaimCodeTask(task);
          setClaimCodeInput("");
          setClaimCodeError(claimCode ? "That code did not match. Try again." : null);
          return "This favour needs a claim code. Open it from the board to enter the code.";
        }
        if (err.required) {
          setUpgradePrompt({ required: err.required, current: err.current });
          return `This favour needs ${err.required} verification.`;
        }
        setStatusToast({ message: err.error || "Claim failed. Try again.", color: "text-error-600", visible: true });
        if (statusToastTimer.current) clearTimeout(statusToastTimer.current);
        statusToastTimer.current = setTimeout(() => setStatusToast(prev => ({ ...prev, visible: false })), 4000);
        return err.error || "Claim failed. Try again.";
      }
      setClaimCodeTask(null);
      setClaimCodeInput("");
      setClaimCodeError(null);
      hapticSuccess();
      const claimed = await res.json();
      setClaimSuccessTask(claimed.task || task);
      fetchTasks();
      return null;
    } catch (err) {
      setClaimTxError({ message: err instanceof Error ? err.message : "Claim failed. Try again.", taskId: task.id, retry: () => {} });
      return err instanceof Error ? err.message : "Claim failed. Try again.";
    }
  }, [userId, fetchTasks, onReauth]);

  const campaigns = useMemo(() => getCampaigns(), []);
  const [selectedCampaign, setSelectedCampaign] = useState<Campaign | null>(null);
  // When the post wizard is opened from a campaign page, tasks it creates are
  // tagged with that campaign id (activates strict campaign scoping). Cleared for
  // any normal post so standalone tasks stay unlinked.
  const [postCampaignId, setPostCampaignId] = useState<string | null>(null);

  const openQuickPost = () => {
    hapticTap();
    setPostQuickTemplate(5); // Quick opinion — online, 1 pt, fastest path
    setPostCampaignId(null);
    setView("post");
  };

  if (view === "campaign" && selectedCampaign) {
    return (
      <CampaignPage
        campaign={selectedCampaign}
        tasks={tasks}
        userId={userId}
        onBack={() => setView("board")}
        onTaskTap={(task) => { setSelectedTask(task); setView("detail"); }}
        onSubmitProof={(task) => { setSelectedTask(task); setView("proof"); }}
        onPostTask={() => { setPostCampaignId(selectedCampaign.id); setView("post"); }}
      />
    );
  }

  if (view === "setup") {
    return <FavourSetupStart draft={setupDraft}
      onChange={draft => setSetupState({ owner: userId, draft })}
      onCancel={() => { window.history.replaceState(null, "", "/"); setView("board"); }}
      onContinue={() => {
        const target = favourSetupTarget(setupDraft);
        if (!target || !setupDraft.kind) return;
        setSetupLaunch({ owner: userId, kind: setupDraft.kind, ask: target.ask });
        if (target.view === "post") { setPostPaid(false); setPostCampaignId(null); setPostQuickTemplate(null); }
        // Setup owns the current page; do not leave an extra plan entry behind on Back.
        if (target.view === "project-reviews") window.history.replaceState(null, "", "/?campaign=project-reviews");
        setView(target.view);
      }} />;
  }

  if (view === "launch") {
    return (
      <CampaignDraftForm
        key={`${userId ?? "guest"}:${activeSetup?.kind ?? "legacy"}`}
        initialBrief={activeSetup?.kind === "campaign" ? activeSetup.ask : undefined}
        onBriefChange={activeSetup?.kind === "campaign" ? updateSetupAsk : undefined}
        onReauth={onReauth}
        onCancel={() => setView(activeSetup?.kind === "campaign" ? "setup" : "board")}
        onSaved={(d) => { setJustSavedDraft(d.id); setDrafts((prev) => [d, ...prev.filter((x) => x.id !== d.id)]); setDraftsKey((n) => n + 1); setView("drafts"); }}
      />
    );
  }
  if (view === "drafts") {
    return (
      <CampaignDraftList
        drafts={drafts}
        justSaved={justSavedDraft}
        onReauth={onReauth}
        onDone={() => { setJustSavedDraft(null); setView("board"); }}
        onPublished={(c) => { fetchTasks(); setDraftsKey((n) => n + 1); setCompanyCampaignId(c.id); setView("company"); }}
        onOpen={(id) => { setCompanyCampaignId(id); setView("company"); }}
        onChanged={() => setDraftsKey((n) => n + 1)}
      />
    );
  }
  if (view === "companies") {
    return (
      <ForCompaniesView
        onBack={() => setView("board")}
        onLaunch={() => { hapticTap(); setView("launch"); }}
        drafts={drafts.length}
        onSeeDrafts={() => { hapticTap(); setJustSavedDraft(null); setView("drafts"); }}
      />
    );
  }
  if (view === "company" && companyCampaignId) {
    return (
      <CompanyCampaignView
        id={companyCampaignId}
        tasks={tasks}
        completedIds={completedIds}
        onJoin={(t) => startFavour(t)}
        onBack={() => setView("board")}
      />
    );
  }
  if (view === "project-reviews") {
    // The proof step pushes the same address as a new entry: browser back from it
    // returns to this project with the finding still filled in, not the previous one.
    // Browse owns the signed-out finding until account handoff. Setup still resets on an account change.
    const projectReviewKey = activeSetup?.kind === "project-review" ? `plan:${userId ?? "guest"}` : "review-browse";
    return <ProjectReviewCampaign key={projectReviewKey} tasks={tasks} completedIds={completedIds} userId={userId} onReauth={onReauth}
      initialPlanAsk={activeSetup?.kind === "project-review" ? activeSetup.ask : undefined}
      onPlanAskChange={activeSetup?.kind === "project-review" ? updateSetupAsk : undefined}
      onSetup={() => openSetup("project-review")}
      onSetupBack={activeSetup?.kind === "project-review" ? () => { window.history.replaceState(null, "", "/"); setView("setup"); } : undefined}
      onBack={() => { window.history.pushState(null,"","/"); setView("board"); }}
      onStart={(task,note) => { if (!userId) { onReauth?.(); return; } window.history.pushState({ ...PROJECT_PROOF_ENTRY },"",window.location.pathname+window.location.search); setProjectProofNote(note); setSelectedTask(task); setProofFrom("project-reviews"); setView("proof"); }} />;
  }
  if (view === "welcome" && welcome) {
    return (
      <WelcomeCampaignView
        welcome={welcome}
        signedIn={walletUser}
        busyId={welcomeBusy}
        error={welcomeError}
        onStart={(step: WelcomeStepView) => { if (!walletUser) { localStorage.setItem(PENDING_WELCOME_KEY, "true"); onReauth?.(); } else startWelcomeStep(step.sourceTaskId); }}
        onBack={() => { window.history.replaceState(null, "", "/"); setWelcomeError(null); setView("board"); }}
        onDiscover={() => { window.history.replaceState(null, "", "/"); setWelcomeError(null); setView("board"); }}
      />
    );
  }
  if (view === "demo") {
    return (
      <TokenLaunchPreviewView
        onBack={() => { window.history.replaceState(null, "", "/"); setView("board"); }}
        onWelcome={() => { hapticTap(); window.history.replaceState(null, "", "/?campaign=welcome"); setView("welcome"); }}
      />
    );
  }
  if (view === "jury") {
    // The deck shown in the feed is judged as-is. On close, a fresh deck is issued
    // for the next preview, since judged cards are consumed.
    return <JuryMode userId={userId} onClose={() => { setView("board"); setReviewDeckKey((n) => n + 1); }} onReauth={onReauth} initialCards={reviewDeck} />;
  }

  if (view === "post") {
    const leave = (refresh: boolean) => { setPostCampaignId(null); setPostQuickTemplate(null); setPostPaid(false); setView(activeSetup?.kind === "favour" && !refresh ? "setup" : "board"); if (refresh) fetchTasks(); };
    // Campaign posts and the paid wizard keep the full flow. Everything else is
    // the one-screen points favour.
    if (!postCampaignId && !postPaid) {
      return <QuickPost key={`${userId ?? "guest"}:${activeSetup?.kind ?? "legacy"}`} initialAsk={activeSetup?.kind === "favour" ? activeSetup.ask : undefined} onAskChange={activeSetup?.kind === "favour" ? updateSetupAsk : undefined} userId={userId} onReauth={onReauth} onDone={() => leave(true)} onCancel={() => leave(false)} onPaid={() => { setPostQuickTemplate(null); setPostPaid(true); }} />;
    }
    return <PostTask userId={userId} onReauth={onReauth} paid={postPaid} campaignId={postCampaignId ?? undefined} quickStartTemplate={postQuickTemplate ?? undefined} onDone={() => leave(true)} onCancel={() => leave(false)} />;
  }

  if (view === "proof" && selectedTask) {
    // In-app exit from a project proof consumes its own marked history entry, so
    // Return/Done/Cancel leave no duplicate step behind. Other entries are untouched.
    const leaveProof = (to: "board" | "welcome" | "project-reviews") => { if (proofFrom === "project-reviews" && isProjectProofEntry(window.history.state)) window.history.back(); setView(to === "project-reviews" ? "project-reviews" : to === "welcome" && welcome ? "welcome" : "board"); fetchTasks(); setContribRefresh((n) => n + 1); setWelcomeKey((n) => n + 1); };
    const leaveProjectProofForBoard = () => { if (proofFrom === "project-reviews" && isProjectProofEntry(window.history.state)) window.history.replaceState(null, "", "/"); };
    return <div className={proofFrom === "welcome" || proofFrom === "project-reviews" ? "stories-proof" : undefined}>{proofFrom === "project-reviews" && <button type="button" className="project-proof-return" onClick={() => leaveProof("project-reviews")}>← Return to project campaign</button>}<SubmitProof task={selectedTask} userId={userId} initialNote={proofFrom === "project-reviews" ? projectProofNote : undefined} projectReviewReturn={proofFrom === "project-reviews"} onDone={() => leaveProof(proofFrom === "project-reviews" ? "project-reviews" : "board")} onCancel={() => leaveProof(proofFrom)} onWelcome={proofFrom === "welcome" ? () => leaveProof("welcome") : undefined} onCreateTask={() => { leaveProjectProofForBoard(); setPostCampaignId(null); setView("post"); }} onJudge={() => { leaveProjectProofForBoard(); setView("jury"); }} onReauth={onReauth} /></div>;
  }

  if (view === "detail" && selectedTask) {
    return (
      <TaskDetail
        task={selectedTask}
        userId={userId}
        onBack={() => { window.history.replaceState(null, "", "/"); setView("board"); fetchTasks(); }}
        onClaim={() => executeClaimTask(selectedTask)}
        onSubmitProof={() => setView("proof")}
        onReauth={onReauth}
      />
    );
  }

  return (
    <div
      ref={feedContainerRef}
      className="campaign-home stories-shell flex flex-col gap-0 mx-auto w-full min-h-screen bg-gray-50"
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      {/* Header - minimal. The top tab bar is GONE (Oscar Jul 5: two
          navigations create confusion) — Polls and History are bottom-nav
          pages now; this screen is only the board. */}
      <div className="sticky top-0 z-10 bg-white border-b border-gray-100">
        <div className="flex items-center justify-between px-6 py-3">
          <h1 className="campaign-wordmark text-gray-900">FAVOUR</h1>
          {!userId && <button type="button" onClick={onReauth} className="min-h-[44px] text-[13px] font-semibold">Sign in</button>}
          {userId && (
            <button
              onClick={() => { hapticTap(); openSetup("favour"); }}
              className="bg-gray-900 text-white text-[13px] font-semibold px-4 py-2 rounded-full active:scale-95 transition-transform min-h-[36px]"
            >
              Request a favour
            </button>
          )}
        </div>
      </div>

      {/* Tab content */}
      <div
        key={tab}
        className="flex-1 flex flex-col"
      >

      {/* THE MAIN ACTION (T3, 2026-09-22): do a piece for a company and earn.
          The company path, the example and "Plan a campaign", is behind the
          quieter "For companies" link. Shown only while a piece is open. */}
      {/* R19 (2026-10-05): the campaign stage leads. Welcome, then a real company
          campaign that may lead (R16 unchanged), then a labelled demo brand. */}
      {tab === "available" && (
        linkedTaskError && <p role="alert" className="mx-6 mt-4 rounded-xl bg-gray-100 px-4 py-3 text-sm text-gray-700">{linkedTaskError}</p>
      )}
      {tab === "available" && <WeeklyCampaign />}
      {tab === "available" && (
        <CampaignStageCards
          campaigns={campaigns}
          onOpenCampaign={(campaign) => { hapticTap(); setSelectedCampaign(campaign); setView("campaign"); }}
          stage={campaignStage}
          welcome={welcome}
          welcomeLoading={welcomeLoading}
          signedIn={walletUser}
          onOpenProjectReviews={() => { hapticTap(); window.history.pushState(null,"","/?campaign=project-reviews"); setView("project-reviews"); }}
          onOpenWelcomeStep={(id) => { if (!welcome) return; hapticTap(); window.history.replaceState(null, "", `/?campaign=welcome&step=${encodeURIComponent(id)}`); setWelcomeError(null); setView("welcome"); }}
          onOpenWelcome={() => { if (!welcome) return; hapticTap(); window.history.replaceState(null, "", "/?campaign=welcome"); setWelcomeError(null); setView("welcome"); }}
          onOpenCompany={(id) => { hapticTap(); window.history.replaceState(null, "", `/?campaign=${encodeURIComponent(id)}`); setCompanyCampaignId(id); setView("company"); }}
          onForCompanies={() => { hapticTap(); openSetup(null); }}
          onPostPaid={() => { hapticTap(); if (!userId) { onReauth?.(); return; } setPostQuickTemplate(null); setPostCampaignId(null); setPostPaid(true); setView("post"); }}
          onOpenDemo={() => { hapticTap(); trackFunnelEvent("demo_brand_tapped"); window.history.replaceState(null, "", "/?campaign=token-plan"); setView("demo"); }}
        />
      )}


      {tab === "available" && loading && <p role="status" className="px-6 py-8 text-gray-500">Loading campaigns…</p>}
      {tab === "available" && fetchError && <p role="alert" className="px-6 py-4 text-gray-600">Campaigns could not load. Please refresh to try again.</p>}
      {tab === "available" && !loading && [...campaignCards.lead, ...campaignCards.rest].map((c) => (
        c.id === campaignStage.company?.campaign.id ? null :
        <CompanyCampaignCard key={c.id} c={c} onOpen={() => { hapticTap(); setCompanyCampaignId(c.id); setView("company"); }} />
      ))}

      {/* Polls tab */}
      {tab === "polls" && (
        <div className="flex-1 px-6 py-4">
          <PollsFeed userId={userId} />
        </div>
      )}

      {/* Content */}
      {["mine", "completed"].includes(tab) && (
      <div className="flex-1 px-6 py-4">
        {/* Section eyebrow — gives favours a little breathing room below the
            campaigns block and names the third section (Oscar Jul 9). */}
        {tab === "available" && !loading && (
          <div className="flex items-baseline justify-between pt-1 pb-3">
            <h2 className="text-[13px] font-bold text-gray-900 tracking-tight">Favours</h2>
            {/* R17: the list can be shorter than the open count (stale favours are
                left out), so say how many are shown instead of implying all of them are. */}
            <span className="text-[11px] text-gray-400">{boardCountLabel(filtered.length, tasks.filter(t => t.status === "open").length)}</span>
          </div>
        )}
        {/* Profile summary for "Mine" tab */}
        {tab === "mine" && (
          <div className="mb-4">
            <div className="bg-white border border-gray-200 rounded-2xl p-5">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-11 h-11 rounded-full bg-gray-900 flex items-center justify-center">
                  <span className="text-sm font-bold text-white">{userId?.slice(-2).toUpperCase()}</span>
                </div>
                <div className="flex-1">
                  <p className="text-sm font-semibold text-gray-900">{userId ? shortId(userId) : ""}</p>
                  <VerificationBadge level={verificationLevel} size="md" />
                </div>
                <button onClick={onLogout} className="text-[11px] text-gray-400 min-h-[44px] flex items-center">
                  Sign out
                </button>
              </div>
              <div className="grid grid-cols-3 gap-3 text-center">
                <div>
                  <p className="text-2xl font-bold text-gray-900">${totalEarned.toFixed(0)}</p>
                  <p className="text-[11px] text-gray-400 mt-0.5">Earned</p>
                </div>
                <div>
                  <p className="text-2xl font-bold text-gray-900">{completedByClaiming.length}</p>
                  <p className="text-[11px] text-gray-400 mt-0.5">Done</p>
                </div>
                <div>
                  <p className="text-2xl font-bold text-gray-900">{totalPosted}</p>
                  <p className="text-[11px] text-gray-400 mt-0.5">Posted</p>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Map view */}
        {mapMode && tab === "available" ? (
          <div className="relative">
            <TaskMap
              tasks={tasks.filter(t => t.status === "open")}
              userLocation={userLocation}
              onSelectTask={(task) => {
                setSelectedTask(task);
                setView("detail");
              }}
            />
            <button
              onClick={() => setMapMode(false)}
              className="absolute top-3 right-3 z-[1000] bg-black/80 backdrop-blur-sm text-white px-3 py-2 rounded-xl text-xs font-semibold border border-gray-200 active:scale-95 transition-transform flex items-center gap-1.5"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
              Close map
            </button>
          </div>
        ) : loading ? (
          <div className="flex flex-col gap-2.5">
            {[0, 1, 2, 3].map((i) => (
              <div key={i}>
                <SkeletonCard />
              </div>
            ))}
          </div>
        ) : fetchError && tasks.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 gap-4">
            <div className="w-12 h-12 rounded-full bg-red-50 flex items-center justify-center">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" /><line x1="15" y1="9" x2="9" y2="15" /><line x1="9" y1="9" x2="15" y2="15" />
              </svg>
            </div>
            <div className="text-center">
              <p className="text-sm text-gray-400 font-medium">Failed to load favours</p>
              <p className="text-xs text-gray-500 mt-1">Check your connection and try again.</p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setLoading(true);
                setFetchError(false);
                fetchTasks();
              }}
            >
              Retry
            </Button>
          </div>
        ) : filtered.length === 0 ? (
          <>
            {tab === "available" ? (
              <EmptyBoardTeach onPost={openQuickPost} />
            ) : (
              <div className="flex flex-col items-center justify-center py-20 gap-2 animate-[fadeSlideIn_0.4s_ease-out]">
                <p className="text-[28px] font-bold text-gray-200 tracking-tight">No history</p>
                <p className="text-[14px] text-gray-400">Complete a favour to see it here</p>
              </div>
            )}
          </>
        ) : tab === "completed" ? (
          <div className="flex flex-col gap-2.5">
            {filtered.map((task) => (
              <div
                key={task.id}
                className="rounded-2xl overflow-hidden bg-white border border-gray-200 cursor-pointer active:scale-[0.98] transition-all"
                onClick={() => { setSelectedTask(task); setView("detail"); }}
              >
                {/* Same card as /history (2026-09-21): points badge always top-right
                    of the header, description clamped, image a fixed height. The badge
                    used to sit on the photo corner on one card and in a side column on
                    the next, so the reward moved every time the eye did. */}
                <div className="p-4 pb-3 flex items-start gap-3">
                  <p className="flex-1 min-w-0 text-[14px] font-medium leading-snug text-gray-900 line-clamp-3 break-words">{task.description}</p>
                  <span className="shrink-0 text-[12px] font-bold text-gray-900 bg-gray-100 rounded-full px-2.5 py-1">{rewardLabel(task)}</span>
                </div>
                {task.proofImageUrl && (
                  <img src={task.proofImageUrl} alt="Proof" className="w-full h-40 object-cover bg-gray-100" loading="lazy" />
                )}
                <p className="px-4 pt-2 pb-4 text-xs text-gray-400 truncate">{task.location} &middot; {timeAgo(task.createdAt)}</p>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {(tab === "available" ? boardTasks : filtered).map((task, i) => (
              <Fragment key={task.id}>

                <div
                  style={{ animationDelay: `${i * 50}ms` }}
                  className="rounded-2xl"
                >
                  <TaskCard
                    task={task}
                    userId={userId}
                    userLocation={userLocation}
                    verificationLevel={verificationLevel}
                    isNew={tab === "available" && freshIds.has(task.id)}
                    onTap={() => {
                      setSelectedTask(task);
                      setView("detail");
                    }}
                    onClaim={() => executeClaimTask(task)}
                    onSubmitProof={() => openProof(task)}
                  />
                </div>
              </Fragment>
            ))}

          </div>
        )}
            {/* R16: campaigns that may not lead (unchecked company, thin brief, no
                product, nothing open) sit below the favours, labelled. Demoted,
                never dropped; only the operator's hidden state removes one. */}
            {tab === "available" && campaignCards.rest.length > 0 && (
              <section aria-label="More company campaigns" className="flex flex-col gap-2.5 pb-4">
                <p className="pt-4 text-[12px] font-semibold text-gray-500">More company campaigns</p>
                {campaignCards.rest.map((c) => (
                  <CompanyCampaignCard key={c.id} c={c} onOpen={() => { hapticTap(); setCompanyCampaignId(c.id); setView("company"); }} />
                ))}
              </section>
            )}
      </div>
      )}

      {/* Claim transaction success banner */}
      {claimTxSuccess && (
        <div className="mx-4 mb-2 bg-green-50 border border-green-200 rounded-xl p-3 flex items-center gap-2.5">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" />
          </svg>
          <div className="flex-1 min-w-0">
            <p className="text-xs text-green-600 font-medium">Confirmed on World Chain</p>
            <p className="text-xs text-gray-400 font-mono truncate">{claimTxSuccess.hash}</p>
          </div>
          <a
            href={`https://worldscan.org/tx/${claimTxSuccess.hash}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-gray-900 underline underline-offset-2 shrink-0 min-h-[44px] flex items-center"
          >
            Explorer
          </a>
          <button
            onClick={() => setClaimTxSuccess(null)}
            className="text-gray-400 hover:text-gray-500 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center"
            aria-label="Dismiss"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      )}

      {/* Claim transaction error banner */}
      {claimTxError && (
        <div className="mx-4 mb-2 bg-red-50 border border-red-200 rounded-xl p-3 flex items-center gap-2.5">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10" /><line x1="15" y1="9" x2="9" y2="15" /><line x1="9" y1="9" x2="15" y2="15" />
          </svg>
          <p className="flex-1 text-xs text-red-400 font-medium">{claimTxError.message}</p>
          <button
            onClick={() => { setClaimTxError(null); claimTxError.retry(); }}
            className="text-xs text-gray-900 underline underline-offset-2 shrink-0 min-h-[44px] flex items-center font-medium"
          >
            Retry
          </button>
          <button
            onClick={() => setClaimTxError(null)}
            className="text-gray-400 hover:text-gray-500 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center"
            aria-label="Dismiss error"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      )}

      {/* Footer */}
      <div className="flex items-center justify-center py-6">
        <span className="text-[10px] text-gray-300 tracking-wide">FAVOUR &middot; World Chain</span>
      </div>

      </div>
      {/* End tab content */}

      {/* Upgrade prompt modal */}
      <AlertDialog open={!!upgradePrompt} onOpenChange={() => setUpgradePrompt(null)}>
        <AlertDialogContent>
          <AlertDialogHeader
            icon={
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#111827" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
            }
          >
            <AlertDialogTitle>Verification Required</AlertDialogTitle>
            <AlertDialogDescription>World ID upgrade needed</AlertDialogDescription>
          </AlertDialogHeader>

          {upgradePrompt && (
            <div className="px-6 pb-4">
              <div className="bg-gray-50 border border-gray-200 rounded-xl p-3 mb-4">
                <div className="flex items-center justify-between mb-2">
                  <Typography variant="label" level={2} className="text-gray-400 uppercase tracking-wider">Required level</Typography>
                  <Typography variant="body" level={3} className="font-semibold">
                    {upgradePrompt.required === "orb" ? "Orb Verified" : upgradePrompt.required === "device" ? "Device Verified" : "Wallet Verified"}
                  </Typography>
                </div>
                <div className="flex items-center justify-between">
                  <Typography variant="label" level={2} className="text-gray-400 uppercase tracking-wider">Your level</Typography>
                  <Typography variant="body" level={3} className="font-medium">
                    {upgradePrompt.current === "orb" ? "Orb" : upgradePrompt.current === "device" ? "Device" : upgradePrompt.current === "wallet" ? "Wallet" : "None"}
                  </Typography>
                </div>
              </div>

              <Typography variant="body" level={4} className="text-gray-400 leading-relaxed">
                Verify your identity in World App to unlock higher-paying bounties.
              </Typography>
            </div>
          )}

          <AlertDialogFooter>
            <AlertDialogClose asChild>
              <Button fullWidth variant="primary" size="lg">Got it</Button>
            </AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!claimCodeTask} onOpenChange={(open) => {
        if (!open) { setClaimCodeTask(null); setClaimCodeInput(""); setClaimCodeError(null); }
      }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Enter access code</AlertDialogTitle>
            <AlertDialogDescription>Use the code from the person who posted this favour.</AlertDialogDescription>
          </AlertDialogHeader>
          <form className="flex flex-col gap-3 px-6 pb-4" onSubmit={(event) => {
            event.preventDefault();
            if (claimCodeTask && claimCodeInput.trim()) void executeClaimTask(claimCodeTask, claimCodeInput.trim());
          }}>
            <input aria-label="Access code" autoComplete="off" autoCapitalize="none" value={claimCodeInput}
              onChange={(event) => setClaimCodeInput(event.target.value)} className="rounded-xl border border-gray-300 p-3" />
            {claimCodeError && <p role="alert" className="text-sm text-red-600">{claimCodeError}</p>}
            <Button type="submit" disabled={!claimCodeInput.trim()} variant="primary">Claim favour</Button>
          </form>
          <AlertDialogFooter>
            <AlertDialogClose asChild><Button variant="tertiary">Cancel</Button></AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Post-claim guidance dialog */}
      <AlertDialog open={!!claimSuccessTask} onOpenChange={() => { setClaimSuccessTask(null); changeTab("mine"); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <div className="flex flex-col items-center gap-2 pt-2">
              <div className="w-12 h-12 rounded-full bg-success-100 flex items-center justify-center">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="rgb(var(--success-600))" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" />
                </svg>
              </div>
              <AlertDialogTitle>Favour accepted!</AlertDialogTitle>
            </div>
            <AlertDialogDescription>
              {claimSuccessTask ? `Here's how to earn ${rewardLabel(claimSuccessTask)}` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {claimSuccessTask && (() => {
            const info = proofInstructions(claimSuccessTask);
            return (
              <div className="px-6 pb-4 flex flex-col gap-3">
                {info.steps.map((step, i) => (
                  <div key={i} className="flex items-start gap-3">
                    <span className="w-6 h-6 rounded-full bg-gray-100 flex items-center justify-center shrink-0 mt-0.5">
                      <span className="text-xs font-bold text-gray-500">{i + 1}</span>
                    </span>
                    <Typography variant="body" level={3} className="text-gray-700">{step}</Typography>
                  </div>
                ))}
                <div className="bg-gray-50 border border-gray-200 rounded-xl px-3 py-2 mt-1">
                  <Typography variant="body" level={4} className="text-gray-500">{info.tip}</Typography>
                </div>
              </div>
            );
          })()}

          <AlertDialogFooter>
            <Button
              fullWidth
              variant="primary"
              size="lg"
              onClick={() => {
                setClaimSuccessTask(null);
                changeTab("mine");
              }}
            >
              Got it
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* "Create a task" nudge after first completion */}
      <AlertDialog open={showCreateNudge} onOpenChange={() => setShowCreateNudge(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <div className="flex flex-col items-center gap-2 pt-2">
              <div className="w-12 h-12 rounded-full bg-gray-100 flex items-center justify-center">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#111827" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="8" x2="12" y2="16" />
                  <line x1="8" y1="12" x2="16" y2="12" />
                </svg>
              </div>
              <AlertDialogTitle>Nice work!</AlertDialogTitle>
            </div>
            <AlertDialogDescription>
              You just completed your first favour. Now create one for someone else. Post a task and let others help you out.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose asChild>
              <Button fullWidth variant="secondary" size="lg">Maybe later</Button>
            </AlertDialogClose>
            <Button
              fullWidth
              variant="primary"
              size="lg"
              onClick={() => {
                setShowCreateNudge(false);
                hapticTap();
                setPostCampaignId(null);
                setView("post");
              }}
            >
              + Create a Favour
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function getAgentReason(agentId: string): string {
  const reasons: Record<string, string> = {
    shelfwatch: "Brands need real shelf data. No API for that.",
    freshmap: "Local data goes stale fast. Humans keep it fresh.",
    queuepulse: "No API for real-time queues. Only a human can check.",
    propertycheck: "Listings lie. Someone needs to walk by.",
    dropscout: "Eyes on drops and pop-ups, before anyone else.",
    openclaw: "Crawls the web but can't taste, smell, or verify in person.",
    hermes: "Sends messages but can't make calls or show up.",
    claudecode: "Writes code but can't open an app or tap a screen.",
  };
  return reasons[agentId] || "Needs a human on the ground.";
}

function TaskCard({
  task,
  userId,
  userLocation,
  verificationLevel,
  onTap,
  onClaim,
  onSubmitProof,
  isNew,
}: {
  task: Task;
  userId: string | null;
  userLocation?: { lat: number; lng: number } | null;
  verificationLevel?: string | null;
  onTap: () => void;
  onClaim: () => void;
  onSubmitProof: () => void;
  isNew?: boolean;
}) {
  const isOwnTask = task.poster === userId;
  const isClaimant = task.claimant === userId;
  const distance = userLocation && task.lat && task.lng
    ? haversineKm(userLocation.lat, userLocation.lng, task.lat, task.lng)
    : null;

  const hoursLeft = (new Date(task.deadline).getTime() - Date.now()) / 3600_000;
  const isAgentTask = !!(task.agent || task.poster?.startsWith("agent_"));
  // R17: the same rule the ranker uses (board-rank.ts isStale), not a hand copy.
  const isStale = isStaleFavour(task, Date.now());
  // Funding + urgency signals for the browse card. isUnfundedMoney and endingSoon
  // are mutually exclusive (one requires unfunded, the other funded), so at most
  // one status chip shows per card. Green/urgency only ever attaches to real money.
  const funded = isFunded(task);
  const isUnfundedMoney = task.status === "open" && task.rewardType !== "points" && !funded;
  const endingSoon = task.status === "open" && funded && hoursLeft > 0 && hoursLeft < 4;

  return (
    <div
      onClick={onTap}
      className="rounded-2xl p-4 flex flex-col gap-3 cursor-pointer active:scale-[0.98] transition-all bg-white border border-gray-200"
    >
      <img src="/favour-invitation.svg" alt="" className="favour-card-image rounded-xl" loading="lazy" />
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-gray-100 flex items-center justify-center text-gray-500 shrink-0 mt-0.5">
          <CategoryIcon category={task.category} size={18} />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-[15px] font-medium leading-snug break-words text-gray-900 line-clamp-2">{task.description}</p>
          <div className="flex items-center flex-wrap gap-x-2 gap-y-1 mt-1.5">
            {isNew && (
              <span className="text-[12px] font-semibold text-gray-900 bg-gray-100 rounded-md px-2 py-1 shrink-0">New</span>
            )}
            {isUnfundedMoney ? (
              // Escrow-v2 is demand-gated: unfunded-while-open is the design
              // (poster funds when someone accepts), not a broken promise.
              <span className="text-[12px] font-semibold text-warning-700 bg-warning-100 rounded-md px-2 py-1 shrink-0">{task.rewardType === "usdc-v2" ? "Funds on accept" : "Not funded"}</span>
            ) : endingSoon ? (
              <span className="text-[12px] font-semibold text-warning-700 bg-warning-100 rounded-md px-2 py-1 shrink-0">Ending soon</span>
            ) : isStale ? (
              <span className="text-[12px] font-semibold text-gray-400 bg-gray-100 rounded-md px-2 py-1 shrink-0">Open a while</span>
            ) : null}
            {/* The agent's NAME, not a generic chip (2026-09-21): an ask is only as
                trustworthy as knowing who is asking, and "OpenClaw asked" already
                says so on the mission card. Falls back to "Agent" when unnamed. */}
            {isAgentTask && (
              <span className="text-[12px] font-semibold text-gray-700 bg-gray-100 rounded-md px-2 py-1 shrink-0">{authorLabel(task) ?? "Agent"}</span>
            )}
            <span className="text-xs text-gray-400 truncate max-w-[140px]">{task.location}</span>
            {distance !== null && (
              <>
                <span className="text-xs text-gray-300">&middot;</span>
                <span className="text-xs text-gray-500 font-medium">{formatDistance(distance)}</span>
              </>
            )}
            <span className="text-xs text-gray-300">&middot;</span>
            <span className="text-xs text-gray-400">{timeAgo(task.createdAt)}</span>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <RewardBadge task={task} hero />
        </div>
      </div>

      {task.status === "open" && userId && !isOwnTask && (
        <button
          onClick={(e) => { e.stopPropagation(); task.rewardType === "usdc-v2" ? onClaim() : onSubmitProof(); }}
          className="w-full bg-gray-900 text-white text-[13px] font-semibold py-3 rounded-xl active:scale-[0.98] transition-transform min-h-[44px]"
        >
          {task.rewardType === "usdc-v2" ? "Accept paid favour" : "Start favour"}
        </button>
      )}

      {task.status === "claimed" && isClaimant && (
        <button
          onClick={(e) => { e.stopPropagation(); if (task.rewardType !== "usdc-v2" || task.escrowTxHash) onSubmitProof(); }}
          disabled={task.rewardType === "usdc-v2" && !task.escrowTxHash}
          className="w-full border border-gray-200 text-gray-900 text-[13px] font-semibold py-3 rounded-xl active:scale-[0.98] transition-transform min-h-[44px] disabled:text-gray-400 disabled:bg-gray-50"
        >
          {task.rewardType === "usdc-v2" && !task.escrowTxHash ? "Waiting for payment" : "Submit proof"}
        </button>
      )}

      {isOwnTask && task.status === "open" && (
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-gray-400">You posted</span>
        </div>
      )}
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const labels: Record<string, string> = {
    open: "Open",
    claimed: "In progress",
    completed: "Done",
    failed: "Failed",
    expired: "Expired",
  };

  return (
    <Pill checked={status === "completed"}>
      {labels[status] || status}
    </Pill>
  );
}

function AgentBadge({ agent }: { agent: AgentInfo }) {
  return (
    <div
      className="flex items-center gap-1.5 rounded-lg px-2 py-1 border"
      style={{
        backgroundColor: `${agent.color}10`,
        borderColor: `${agent.color}30`,
      }}
    >
      <span className="text-xs">{agent.icon}</span>
      <span className="text-xs font-bold tracking-wide" style={{ color: agent.color }}>
        {agent.name}
      </span>
      <svg width="8" height="8" viewBox="0 0 24 24" fill="none" stroke={agent.color} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      </svg>
    </div>
  );
}

// VerificationBadge and RequiredTierBadge are imported from @/components/VerificationBadge

// Shared with the tasks API, which rejects verbatim template copy — templates
// are hints shown as the placeholder, never submitted text.

// Minimal stroke icons for the post templates (design system: SVG, not emoji).
function TemplateIcon({ index }: { index: number }) {
  const p = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  switch (index) {
    case 0: return <svg {...p}><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" /></svg>;
    case 1: return <svg {...p}><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" /></svg>;
    case 2: return <svg {...p}><path d="m3 11 18-5v12L3 14v-3z" /><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" /></svg>;
    case 3: return <svg {...p}><rect width="14" height="20" x="5" y="2" rx="2" /><path d="M12 18h.01" /></svg>;
    case 4: return <svg {...p}><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" /><circle cx="12" cy="10" r="3" /></svg>;
    default: return <svg {...p}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>;
  }
}

// Guided create-favour wizard. One decision per screen, tap to advance,
// micro-animated step transitions. State + submit logic are unchanged from the
// old single-screen form: only the render/flow is rebuilt into a step machine.
// Steps: 0 pick type -> 1 describe -> 2 reward + fund (goes live) -> 3 confirmation.
type WizardStep = 0 | 1 | 2 | 3;

// The points favour: one screen, one ask, one button. Oscar, 2026-09-21:
// points favours should be quick and easy to post; real USDC favours can
// require more work. So this is the default "+ New", and the paid wizard below
// is one clearly labelled link away, never a toggle on this screen. Every rule
// that matters is still the server's (1 to 10 pts, own words, one a day).
const QUICK_POINTS = ["1", "5", "10"];
// The World UI kit ships an UNLAYERED preflight (see globals.css) that resets
// font, padding, border colour and background on button and textarea, and it
// outranks Tailwind's layered utilities. Selected states and the big ask text
// were invisible at 390 px until these load-bearing styles moved inline.
const quickChoice = (on: boolean, points = false): React.CSSProperties => ({
  border: `1px solid ${on ? (points ? "#d97706" : "#111827") : "#e5e7eb"}`,
  background: on && points ? "#fffbeb" : "#ffffff",
  color: on ? (points ? "#b45309" : "#111827") : "#6b7280",
  fontWeight: on ? 600 : 400,
});

// One signature, then the same request once more. Only on `reauth_required`,
// and only once: a loop would ask a person who declined to keep declining.
async function retryAfterReauth(
  res: Response,
  send: () => Promise<Response>,
  onReauth?: () => void | Promise<void>,
): Promise<Response> {
  // 401 too (14 Oct 2026): the hard gates answer 401 when there is no session at all.
  if ((res.status !== 401 && res.status !== 403) || !onReauth) return res;
  const peek = await res.clone().json().catch(() => ({} as Record<string, unknown>));
  if (peek.code !== "reauth_required") return res;
  await onReauth();
  return send();
}

// THE FEED COMPOSER (FAVOUR-FEED-CONTRIBUTIONS-2026-09-21). One line at the top
// of Favours: type an ask, post it. Defaults are the common case (anyone can
// answer, online, 5 points); the answer/photo and points choices appear once
// typing starts. Everything the server refuses is shown verbatim, because the
// server's refusal is the honest one (one free points favour a day, own words,
// no gibberish). Posting is bound to the caller's session by POST /api/tasks
// (PR 13), so a lapsed session re-authenticates once and the same ask is resent.
function FeedComposer({
  userId,
  onReauth,
  onPosted,
  onMore,
}: {
  userId: string;
  onReauth?: () => void | Promise<void>;
  onPosted: () => void;
  onMore: () => void;
}) {
  const [ask, setAsk] = useState("");
  const [photo, setPhoto] = useState(false);
  const [points, setPoints] = useState("5");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [posted, setPosted] = useState<string | null>(null);

  const trimmed = ask.trim();
  const open = trimmed.length > 0;
  const unedited = isTemplateCopy(trimmed);
  const canPost = trimmed.length >= MIN_DESCRIPTION_LENGTH && !unedited && !submitting;

  const post = async () => {
    if (!canPost) return;
    setSubmitting(true);
    setError(null);
    try {
      const send = () => fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          poster: userId,
          category: photo ? "photo" : "custom",
          description: trimmed,
          location: "Online",
          lat: null,
          lng: null,
          bountyUsdc: Number(points),
          deadlineHours: 24,
          rewardType: "points",
        }),
      });
      const res = await retryAfterReauth(await send(), send, onReauth);
      if (!res.ok) {
        const data = await res.json().catch(() => ({} as Record<string, unknown>));
        hapticError();
        setError(typeof data.error === "string" ? data.error : "Could not post it. Nothing was saved. Try again.");
        return;
      }
      hapticSuccess();
      setPosted(trimmed);
      setAsk("");
      onPosted();
    } catch {
      hapticError();
      setError("Network error. Nothing was saved. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  if (posted) {
    return (
      <div className="mx-6 mt-4 rounded-2xl border border-gray-200 bg-white px-4 py-3" role="status">
        <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-success-600">Posted · live on the board</p>
        <p className="text-[14px] font-medium text-gray-900 mt-1 line-clamp-2 break-words">{posted}</p>
        <button type="button" onClick={() => setPosted(null)} className="mt-1 min-h-[40px] text-[13px] font-semibold text-gray-900">Ask another</button>
      </div>
    );
  }

  return (
    <div className="mx-6 mt-4 rounded-2xl border border-gray-200 bg-white px-4 py-3">
      <label htmlFor="feed-composer" className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-900">Ask for a favour</label>
      <div className="flex items-center gap-2 mt-1">
        <input
          id="feed-composer"
          type="text"
          value={ask}
          onChange={(e) => { setAsk(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === "Enter") post(); }}
          maxLength={280}
          placeholder="Ask anyone for something quick"
          className="flex-1 min-w-0 min-h-[44px] bg-transparent text-[15px] text-gray-900 placeholder:text-gray-400 focus:outline-none"
        />
        <button
          type="button"
          onClick={post}
          disabled={!canPost}
          className="shrink-0 min-h-[40px] px-4 rounded-full bg-gray-900 text-white text-[13px] font-semibold disabled:opacity-25 active:scale-95 transition-transform"
        >
          {submitting ? "Posting" : "Post"}
        </button>
      </div>
      {open && (
        <div className="mt-2 flex flex-col gap-2">
          {unedited && <p className="text-[12px] text-amber-700">Make it yours: change a few words first.</p>}
          {!unedited && trimmed.length < MIN_DESCRIPTION_LENGTH && (
            <p className="text-[12px] text-gray-400">A few more words so people know what counts as done.</p>
          )}
          <div className="flex gap-2">
            {[{ k: false, label: "An answer" }, { k: true, label: "A photo" }].map((o) => (
              <button
                key={o.label}
                type="button"
                onClick={() => { hapticSelection(); setPhoto(o.k); }}
                aria-pressed={photo === o.k}
                className={`flex-1 min-h-[40px] rounded-xl text-[13px] ${photo === o.k ? "bg-gray-900 text-white" : "bg-gray-100 text-gray-700"}`}
              >
                {o.label}
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            {QUICK_POINTS.map((amt) => (
              <button
                key={amt}
                type="button"
                onClick={() => { hapticSelection(); setPoints(amt); }}
                aria-pressed={points === amt}
                className={`flex-1 min-h-[40px] rounded-xl text-[13px] tabular-nums ${points === amt ? "bg-gray-900 text-white" : "bg-gray-100 text-gray-700"}`}
              >
                {amt} pts
              </button>
            ))}
          </div>
          <p className="text-[12px] text-gray-400">Points are paid by FAVOUR, not by you. One free points favour a day.</p>
          <button type="button" onClick={onMore} className="self-start min-h-[40px] text-[13px] text-gray-500">At a specific place, or for USDC</button>
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-[13px] text-error-700">{error}</p>}
    </div>
  );
}

// REVIEW A PROOF (FAVOUR-FEED-CONTRIBUTIONS-2026-09-21). The first real proof in
// the deck and how many are waiting. The image is the opaque card image served by
// the jury route, so the preview reveals nothing the game would not.
function ReviewEntryCard({
  entry,
  proof,
  waiting,
  onReview,
}: {
  entry: ReviewEntry;
  // A REAL finished proof from the strip, or null. Never a card from the deck.
  proof: Task | null;
  waiting: number;
  onReview: () => void;
}) {
  return (
    <section aria-label="Review favours" className="mx-6 mt-4 rounded-2xl border border-gray-200 bg-white overflow-hidden">
      <div className="p-4 pb-3 flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-900">{entry.title}</p>
          <p className="text-[14px] leading-snug text-gray-700 mt-1">{entry.line}</p>
        </div>
        {waiting > 0 && (
          <span className="shrink-0 text-[12px] font-bold text-gray-900 bg-gray-100 rounded-full px-2.5 py-1">{waiting} waiting</span>
        )}
      </div>
      {proof?.proofImageUrl && (
        <img src={proof.proofImageUrl} alt="A finished proof" loading="lazy" className="w-full h-40 object-cover bg-gray-100" />
      )}
      <div className="p-4 pt-3">
        {entry.flagged && <p className="text-[13px] font-semibold text-yellow-600">{entry.flagged}</p>}
        <p className="text-[12px] text-gray-500 mt-1">{entry.qualification}</p>
        <button
          type="button"
          onClick={onReview}
          className="mt-3 w-full min-h-[48px] rounded-full bg-gray-900 text-white text-[15px] font-semibold active:scale-[0.99]"
        >
          {entry.cta}
        </button>
      </div>
    </section>
  );
}

function pointsLabel(value: string): string {
  return `${value} ${value === "1" ? "pt" : "pts"}`;
}

function QuickPost({
  initialAsk,
  onAskChange,
  userId,
  onDone,
  onCancel,
  onPaid,
  onReauth,
}: {
  initialAsk?: string;
  onAskChange?: (ask: string) => void;
  userId: string | null;
  onDone: () => void;
  onCancel: () => void;
  onPaid: () => void;
  onReauth?: () => void | Promise<void>;
}) {
  const [ask, setAsk] = useState(initialAsk ?? "");
  useEffect(() => { onAskChange?.(ask); }, [ask, onAskChange]);
  const [photo, setPhoto] = useState(false);
  const [points, setPoints] = useState("5");
  const [atPlace, setAtPlace] = useState(false);
  const [place, setPlace] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [posted, setPosted] = useState(false);
  const [postedId, setPostedId] = useState<string | null>(null);
  const [shareMessage, setShareMessage] = useState<string | null>(null);
  const [paidOpen, setPaidOpen] = useState(false);
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);

  useEffect(() => {
    fetch("/api/escrow-v2")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d?.enabled) setPaidOpen(true); })
      .catch(() => {});
  }, []);

  // Coordinates only travel with an ask that is tied to a place. An online ask
  // has no reason to carry where the poster was sitting.
  useEffect(() => {
    if (!atPlace || coords || !navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => {},
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }, [atPlace, coords]);

  const trimmed = ask.trim();
  const unedited = isTemplateCopy(trimmed);
  const location = atPlace ? place.trim() : "Online";
  const canPost = !!userId && trimmed.length >= MIN_DESCRIPTION_LENGTH && !unedited && !!location && !submitting;

  const pickIdea = (text: string, isPhoto: boolean) => {
    hapticSelection();
    setAsk(text);
    setPhoto(isPhoto);
    setError(null);
  };

  const post = async () => {
    if (!canPost) return;
    setSubmitting(true);
    setError(null);
    try {
      const send = () => fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          poster: userId,
          category: photo ? "photo" : "custom",
          description: trimmed,
          location,
          lat: atPlace ? coords?.lat ?? null : null,
          lng: atPlace ? coords?.lng ?? null : null,
          bountyUsdc: Number(points),
          deadlineHours: 24,
          rewardType: "points",
        }),
      });
      // Posting is bound to the session (POST /api/tasks). `reauth_required`
      // means the session is gone, not that the favour is bad.
      const res = await retryAfterReauth(await send(), send, onReauth);
      if (!res.ok) {
        // The server's refusal is the honest one (one a day, own words, gibberish).
        const data = await res.json().catch(() => ({} as Record<string, unknown>));
        hapticError();
        setError(typeof data.error === "string" ? data.error : "Could not post it. Nothing was saved. Try again.");
        return;
      }
      hapticSuccess();
      const saved = await res.json().catch(() => null);
      setPostedId(typeof saved?.task?.id === "string" ? saved.task.id : null);
      setPosted(true);
    } catch {
      hapticError();
      setError("Network error. Nothing was saved. Try again.");
    } finally {
      setSubmitting(false);
    }
  };

  if (posted) {
    const link = postedId ? `/?task=${encodeURIComponent(postedId)}` : null;
    const sharePosted = async () => {
      if (!link) return;
      const url = `${window.location.origin}${link}`;
      try {
        if (navigator.share) {
          await navigator.share({ title: "FAVOUR", text: trimmed, url });
          setShareMessage("Share sheet opened.");
        } else if (navigator.clipboard) {
          await navigator.clipboard.writeText(url);
          setShareMessage("Link copied.");
        } else {
          setShareMessage("Open the favour and copy its link from the address bar.");
        }
      } catch { setShareMessage("Share cancelled. Your favour is still live."); }
    };
    return (
      <div className="flex flex-col min-h-[calc(100vh-5rem)] max-w-lg mx-auto w-full bg-gray-50">
        <div className="flex-1 px-6 pt-16 flex flex-col gap-3">
          <p className="text-[10px] font-semibold text-amber-700 tracking-wide uppercase">Points favour &middot; live</p>
          <p className="text-[22px] font-bold text-gray-900 leading-[1.2] tracking-tight break-words">{trimmed}</p>
          <p className="text-[14px] text-gray-500">
            A person signed in with a World wallet can answer it now. The first accepted {photo ? "photo" : "answer"} earns {pointsLabel(points)}, paid by FAVOUR, not by you.
          </p>
          {link && <p className="text-[14px] text-gray-500">Send this favour to someone who can help. Their answer and result stay with this request.</p>}
          {shareMessage && <p role="status" className="text-[13px] text-gray-600">{shareMessage}</p>}
        </div>
        <div className="px-6" style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 24px)" }}>
          {link && <div className="mb-3 flex flex-col gap-2"><Button onClick={sharePosted} variant="primary" fullWidth size="lg">Share this favour</Button><a href={link} className="flex min-h-12 items-center justify-center rounded-full border border-gray-300 text-[14px] font-semibold text-gray-900">Open this favour</a></div>}
          <Button onClick={onDone} variant={link ? "secondary" : "primary"} fullWidth size="lg">Back to campaigns</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col min-h-[calc(100vh-5rem)] max-w-lg mx-auto w-full bg-gray-50">
      <TopBar
        title="New favour"
        startAdornment={<Button variant="tertiary" size="sm" onClick={() => { hapticTap(); onCancel(); }}>Cancel</Button>}
      />
      <div className="flex-1 px-6 pt-5 pb-4 flex flex-col gap-5">
        <div>
          <p className="text-[10px] font-semibold text-amber-700 tracking-wide uppercase">Points favour &middot; free to post</p>
          <textarea
            aria-label="Your ask"
            placeholder="Ask anyone anything quick."
            value={ask}
            onChange={(e) => { setAsk(e.target.value); setError(null); }}
            rows={3}
            autoFocus
            maxLength={280}
            className="mt-2 w-full bg-transparent tracking-tight focus:outline-none placeholder:text-gray-300"
            style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.2, resize: "none", padding: 0, border: "none", background: "transparent" }}
          />
          {unedited ? (
            <p className="text-[13px] text-amber-700">Make it yours: change a few words first.</p>
          ) : !trimmed ? (
            <div className="flex flex-col items-start gap-1.5">
              <p className="text-[12px] text-gray-400">Need an idea?</p>
              {QUICK_IDEAS.slice(0, 3).map((idea) => (
                <button
                  key={idea.text}
                  type="button"
                  onClick={() => pickIdea(idea.text, idea.photo)}
                  className="text-left text-[14px] text-gray-700 rounded-xl min-h-[40px] active:scale-[0.98] transition-transform"
                  style={{ padding: "8px 12px", border: "1px solid var(--favour-border)", background: "var(--favour-field)" }}
                >
                  {idea.text}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div>
          <p className="text-[12px] text-gray-400 mb-2">They send back</p>
          <div className="flex gap-2">
            {[{ k: false, label: "An answer" }, { k: true, label: "A photo" }].map((o) => (
              <button
                key={o.label}
                type="button"
                onClick={() => { hapticSelection(); setPhoto(o.k); }}
                className="flex-1 min-h-[48px] rounded-xl text-[15px] transition-colors"
                style={quickChoice(photo === o.k)}
                aria-pressed={photo === o.k}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>

        <div>
          <p className="text-[12px] text-gray-400 mb-2">Points for the accepted {photo ? "photo" : "answer"}</p>
          <div className="flex gap-2">
            {QUICK_POINTS.map((amt) => (
              <button
                key={amt}
                type="button"
                onClick={() => { hapticSelection(); setPoints(amt); }}
                className="flex-1 min-h-[48px] rounded-xl text-[15px] tabular-nums transition-colors"
                style={quickChoice(points === amt, true)}
                aria-pressed={points === amt}
              >
                {pointsLabel(amt)}
              </button>
            ))}
          </div>
        </div>

        {atPlace ? (
          <div>
            <p className="text-[12px] text-gray-400 mb-2">Where</p>
            <input
              type="text"
              placeholder="A street, venue or area"
              value={place}
              onChange={(e) => setPlace(e.target.value)}
              maxLength={200}
              className="w-full bg-white border border-gray-200 rounded-xl px-4 py-3 text-[15px] focus:outline-none focus:border-gray-400 placeholder:text-gray-400 min-h-[48px]"
            />
            <button type="button" onClick={() => { setAtPlace(false); setPlace(""); }} className="mt-1 min-h-[40px] text-[13px] text-gray-500">Anywhere is fine</button>
          </div>
        ) : (
          <button type="button" onClick={() => { hapticTap(); setAtPlace(true); }} className="self-start min-h-[40px] text-[13px] text-gray-500">
            + Only at a specific place
          </button>
        )}
      </div>

      <div className="px-6 pt-2" style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 20px)" }}>
        {error && (
          <p role="alert" className="mb-3 text-[14px] text-error-700 bg-error-100 border border-error-200 rounded-xl px-4 py-3">{error}</p>
        )}
        <LiveFeedback state={submitting ? "pending" : undefined}>
          <Button onClick={post} disabled={!canPost} variant="primary" fullWidth size="lg">
            {submitting ? "Posting..." : `Post · ${pointsLabel(points)}`}
          </Button>
        </LiveFeedback>
        {paidOpen && (
          <button type="button" onClick={() => { hapticTap(); onPaid(); }} className="w-full mt-2 min-h-[44px] text-[13px] text-gray-500">
            Paying real USDC instead? <span className="text-green-700 font-medium">Set up a paid favour</span>
          </button>
        )}
      </div>
    </div>
  );
}

function PostTask({
  userId,
  onDone,
  onCancel,
  campaignId,
  quickStartTemplate,
  paid = false,
  onReauth,
}: {
  userId: string | null;
  onDone: () => void;
  onCancel: () => void;
  onReauth?: () => void | Promise<void>;
  campaignId?: string;
  /** Opened from "Set up a paid favour": USDC only, no points toggle. */
  paid?: boolean;
  /** Skip type-picker and land on Describe with this POST_TEMPLATES index pre-selected. */
  quickStartTemplate?: number;
}) {
  const [description, setDescription] = useState("");
  const [locationMode, setLocationMode] = useState<"online" | "inperson">("online");
  const [location, setLocation] = useState("Online");
  const [bounty, setBounty] = useState("");
  // Points by default. The legacy "usdc" branch is dead (custody retired); the
  // "usdc-v2" branch appears ONLY when the server says the FavourEscrowV2 rail
  // is open (GET /api/escrow-v2 404s while ESCROW_V2_ENABLED is absent). A v2
  // post moves NO money — the poster funds from their own wallet when a
  // claimant accepts (demand-gated custody).
  const [rewardType, setRewardType] = useState<"usdc" | "points" | "usdc-v2">(paid ? "usdc-v2" : "points");
  const [v2Rail, setV2Rail] = useState<{ maxUsd: number | null; disclosure: string } | null>(null);
  const [v2Checked, setV2Checked] = useState(false);
  useEffect(() => {
    fetch("/api/escrow-v2")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d?.enabled) setV2Rail({ maxUsd: d.maxUsd ?? null, disclosure: d.disclosure || "" }); })
      .catch(() => {})
      .finally(() => setV2Checked(true));
  }, []);
  const [category, setCategory] = useState<"photo" | "delivery" | "check-in" | "custom" | "feedback" | "review" | "social" | "errand">("review");
  const [submitting, setSubmitting] = useState(false);
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [escrowSuccess, setEscrowSuccess] = useState<string | null>(null);
  const [txError, setTxError] = useState<string | null>(null);
  // FAVOUR18: the posted favour's id, so the live screen can open and share it.
  const [postedId, setPostedId] = useState<string | null>(null);
  const [shareNote, setShareNote] = useState<string | null>(null);
  const [selectedTemplate, setSelectedTemplate] = useState<number | null>(null);

  // Step machine + transition direction (drives the left/right micro-animation).
  const [step, setStep] = useState<WizardStep>(0);
  const [dir, setDir] = useState<"fwd" | "back">("fwd");

  const goTo = (next: WizardStep, direction: "fwd" | "back" = "fwd") => {
    hapticTap();
    setDir(direction);
    setStep(next);
  };

  useEffect(() => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => {},
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }, []);

  useEffect(() => {
    if (quickStartTemplate == null || quickStartTemplate < 0 || quickStartTemplate >= POST_TEMPLATES.length) return;
    const t = POST_TEMPLATES[quickStartTemplate];
    setSelectedTemplate(quickStartTemplate);
    setBounty(paid ? "" : t.bounty);
    setCategory(t.category);
    setLocationMode("online");
    setLocation("Online");
    setDir("fwd");
    setStep(1);
  }, [quickStartTemplate]);

  const handleTemplate = (idx: number) => {
    const t = POST_TEMPLATES[idx];
    hapticSelection();
    setSelectedTemplate(idx);
    // The template text is only a placeholder hint; the user writes their own
    // description (the API rejects verbatim template copy).
    setDescription("");
    // Template bounties are points values. A paid favour picks its own dollars.
    setBounty(paid ? "" : t.bounty);
    setCategory(t.category);
    // One tap on a type advances straight to Describe.
    setDir("fwd");
    setStep(1);
  };

  const handleBack = () => {
    if (step === 0) { hapticTap(); onCancel(); return; }
    goTo((step - 1) as WizardStep, "back");
  };

  const handleSubmit = async () => {
    if (!description || !location || !bounty || !userId) return;
    setSubmitting(true);

    let onChainId: number | null = null;
    let escrowTxHash: string | null = null;

    if (rewardType === "usdc" && isMiniKit() && RELAY_ESCROW_ADDRESS) {
      // Pre-check USDC balance so an unfunded wallet gets a clear message instead
      // of World App's opaque "error signing your transaction" (which is what a
      // reverting deposit transferFrom looks like). Only block when we can read a
      // balance AND it's short — an RPC hiccup (null) must not stop a funded user.
      const needed = parseFloat(bounty);
      // The denominator. Without it, fund_wall_hit is a number with nothing to
      // divide by — we could not tell "the wall blocks everyone" from "nobody tries".
      trackClientEvent("usdc_post_attempt", { needed });
      const bal = await readUsdcBalance(userId);
      if (bal !== null && bal < needed) {
        // Measured 2026-07-17: 0 of 22 escrow-funded tasks were funded by a real
        // user — every one came from the agent:relay seeder. We assumed this wall was
        // why. We could not know: it returns BEFORE any record is written, so every
        // user it turns away has been invisible. Absence of a record is not absence
        // of the event. This makes the wall countable before anyone builds a fix for
        // a problem that may not exist.
        trackClientEvent("fund_wall_hit", { needed, balance: bal });
        hapticError();
        setTxError(`You need $${needed} USDC in your World wallet to fund this favour — you have $${bal.toFixed(2)}. Top up USDC on World Chain, or post a Points favour instead (free).`);
        setSubmitting(false);
        return;
      }
      const txPayload = encodeCreateTask(description, parseFloat(bounty), 24);
      if (txPayload) {
        try {
          const countBefore = await readTaskCount().catch(() => 0);
          const txResult = await MiniKit.sendTransaction(txPayload);
          if (txResult) {
            onChainId = countBefore;
            escrowTxHash = extractTxHash(txResult);
            if (escrowTxHash) {
              hapticSuccess();
              setEscrowSuccess(escrowTxHash);
            }
          } else {
            hapticError();
            setTxError("Transaction was rejected. Your USDC was not charged.");
            setSubmitting(false);
            return;
          }
        } catch (err) {
          hapticError();
          setTxError(err instanceof Error ? err.message : "Transaction failed. Your USDC was not charged.");
          setSubmitting(false);
          return;
        }
      }
    }

    try {
      const send = () => fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          poster: userId,
          category,
          description,
          location,
          lat: coords?.lat || null,
          lng: coords?.lng || null,
          bountyUsdc: parseFloat(bounty),
          deadlineHours: 24,
          onChainId,
          escrowTxHash,
          rewardType,
          campaignId,
        }),
      });
      const res = await retryAfterReauth(await send(), send, onReauth);
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        hapticError();
        setTxError(errData.error || "Failed to create task.");
        setSubmitting(false);
        return;
      }
      const saved = await res.json().catch(() => null);
      setPostedId(typeof saved?.task?.id === "string" ? saved.task.id : null);
      hapticSuccess();
    } catch {
      hapticError();
      setTxError("Network error. Please try again.");
      setSubmitting(false);
      return;
    }
    // Live: advance to the confirmation screen instead of leaving immediately.
    setSubmitting(false);
    setDir("fwd");
    setStep(3);
  };

  const isInWorld = isMiniKit();
  const isValid = description && location && bounty && parseFloat(bounty) >= (rewardType === "points" ? 1 : 0.1)
    // Server enforces the same cap; mirroring it here just saves a round trip.
    && !(rewardType === "usdc-v2" && v2Rail?.maxUsd != null && parseFloat(bounty) > v2Rail.maxUsd)
    // A paid favour cannot post until the server has said the rail is open.
    && !(paid && !v2Rail);
  const canDescribe = description.trim().length >= MIN_DESCRIPTION_LENGTH && !!location.trim();

  // Reward-shaped object so RewardBadge / reward.ts stay the single source of truth
  // for the points-vs-money distinction on the confirmation screen.
  const rewardPreview = { rewardType, bountyUsdc: parseFloat(bounty) || 0, escrowTxHash: escrowSuccess, onChainId: null };

  const stepTitle = paid && step < 3 ? "Paid favour" : step === 0 ? "Pick a type" : step === 1 ? "Describe it" : step === 2 ? "Set the reward" : "You're live";
  const stepAnim = dir === "back" ? "tab-slide-left" : "tab-slide-right";

  const presets = rewardType === "points" ? ["1", "5", "10"] : ["5", "15", "25"];

  // Root fills the viewport MINUS the fixed BottomNav reserve (main has pb-20=5rem).
  // Using min-h-screen (100vh) here pushed the footer CTA into the bottom 5rem that
  // the fixed nav overlays, so "Post & Fund" was clipped behind the nav.
  return (
    <div className="flex flex-col min-h-[calc(100vh-5rem)] max-w-lg mx-auto w-full bg-gray-50">
      <TopBar
        title={stepTitle}
        startAdornment={
          step === 3
            ? <span />
            : <Button variant="tertiary" size="sm" onClick={handleBack} aria-label={step === 0 ? "Cancel" : "Back"}>{step === 0 ? "Cancel" : "Back"}</Button>
        }
      />

      {/* Progress dots (3 build steps; hidden on the terminal confirmation) */}
      {step < 3 && (
        <div className="flex items-center justify-center gap-2 pt-3 pb-1">
          {[0, 1, 2].map((d) => (
            <span
              key={d}
              className={`h-1.5 rounded-full transition-all duration-300 ${
                d === step ? "w-6 bg-gray-900" : d < step ? "w-1.5 bg-gray-900" : "w-1.5 bg-gray-200"
              }`}
            />
          ))}
        </div>
      )}

      {/* Re-keyed so each step phases in with a micro-animation */}
      <div key={step} className={`flex-1 flex flex-col ${stepAnim}`}>

        {/* STEP 0 - Pick type */}
        {step === 0 && (
          // One airy column, example text as the hook, zero system metadata —
          // the old 2-col grid with uppercase tier labels read "typed, not
          // breathing" (Oscar Jul 5 review).
          <div className="flex-1 px-6 py-6 flex flex-col gap-3">
            <Typography variant="body" level={3} className="text-gray-400 mb-1">What do you need?</Typography>
            {POST_TEMPLATES.map((t, i) => (
              <button
                key={i}
                onClick={() => handleTemplate(i)}
                className="flex items-start gap-3.5 rounded-2xl border border-gray-200 bg-white px-4 py-4 text-left transition-all active:scale-[0.98] hover:border-gray-300"
              >
                <span className="text-gray-900 shrink-0 mt-0.5"><TemplateIcon index={i} /></span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] font-semibold text-gray-900 leading-tight">{t.label}</span>
                  <span className="block text-[12px] text-gray-400 mt-1 leading-relaxed line-clamp-2">{t.desc}</span>
                </span>
              </button>
            ))}
          </div>
        )}

        {/* STEP 1 - Describe */}
        {step === 1 && (
          <div className="flex-1 px-6 py-5 flex flex-col gap-6">
            <div>
              <Typography variant="label" level={2} className="text-gray-400 mb-2">Description</Typography>
              <textarea
                placeholder={selectedTemplate !== null ? `e.g. ${POST_TEMPLATES[selectedTemplate].desc}` : "Describe exactly what you need done..."}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={4}
                autoFocus
                className="w-full bg-white border border-gray-200 rounded-xl px-4 py-3 text-sm resize-none focus:outline-none focus:border-gray-400 transition-colors placeholder:text-gray-400"
              />
              <Typography variant="body" level={4} className="text-gray-400 mt-1.5">In your own words — be specific about what counts as done.</Typography>
            </div>

            <div>
              <Typography variant="label" level={2} className="text-gray-400 mb-2">Where?</Typography>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => { hapticSelection(); setLocationMode("online"); setLocation("Online"); }}
                  className={`flex-1 rounded-xl border py-3 text-center transition-all min-h-[44px] active:scale-[0.98] ${
                    locationMode === "online" ? "border-gray-900 bg-white" : "border-gray-200 bg-white hover:border-gray-300"
                  }`}
                >
                  <Typography variant="body" level={3} className={locationMode === "online" ? "text-gray-900 font-semibold" : "text-gray-500"}>Online</Typography>
                </button>
                <button
                  onClick={() => { hapticSelection(); setLocationMode("inperson"); setLocation(""); }}
                  className={`flex-1 rounded-xl border py-3 text-center transition-all min-h-[44px] active:scale-[0.98] ${
                    locationMode === "inperson" ? "border-gray-900 bg-white" : "border-gray-200 bg-white hover:border-gray-300"
                  }`}
                >
                  <Typography variant="body" level={3} className={locationMode === "inperson" ? "text-gray-900 font-semibold" : "text-gray-500"}>In person</Typography>
                </button>
              </div>
              {locationMode === "inperson" && (
                <input
                  type="text"
                  placeholder="Address, venue name, or area"
                  value={location}
                  onChange={(e) => setLocation(e.target.value)}
                  className="mt-2 w-full bg-white border border-gray-200 rounded-xl px-4 py-3 text-sm focus:outline-none focus:border-gray-400 transition-colors placeholder:text-gray-400 min-h-[44px] animate-[slideDown_0.25s_ease-out]"
                />
              )}
            </div>
          </div>
        )}

        {/* STEP 2 - Reward + fund */}
        {step === 2 && (
          <div className="flex-1 px-6 py-6 flex flex-col gap-8">
            {/* Escrow-v2 reward picker: appears only when the server says the
                FavourEscrowV2 rail is open. Choosing USDC here moves NO money —
                the poster funds their own wallet -> verified escrow when a
                claimant accepts. The legacy custody picker below stays dead. */}
            {paid && (
              <div className="bg-white border border-green-200 rounded-xl p-4">
                <p className="text-[10px] font-semibold text-green-700 tracking-wide uppercase">Paid favour &middot; real USDC</p>
                <dl className="mt-3 flex flex-col gap-2.5 text-[13px]">
                  <div><dt className="font-semibold text-gray-900">Funding</dt><dd className="text-gray-500">Nothing is charged now. When someone accepts, you fund the escrow from your World wallet.</dd></div>
                  <div><dt className="font-semibold text-gray-900">Who can post</dt><dd className="text-gray-500">A wallet signed in through World App. One person completes it.</dd></div>
                  <div><dt className="font-semibold text-gray-900">Evidence</dt><dd className="text-gray-500">The person who does it submits a photo or answer against your description.</dd></div>
                  <div><dt className="font-semibold text-gray-900">Payout</dt><dd className="text-gray-500">{v2Rail?.disclosure || (v2Checked ? "Not available." : "Loading the escrow terms.")}</dd></div>
                </dl>
                {v2Checked && !v2Rail && <p className="mt-3 text-[13px] text-warning-700">Paid favours are not open right now. Post a points favour instead.</p>}
              </div>
            )}
            {!paid && CUSTODY_RETIRED && v2Rail && (
              <div>
                <Typography variant="label" level={2} className="text-gray-400 mb-2">Reward type</Typography>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => { hapticSelection(); setRewardType("points"); setBounty(""); }}
                    className={`flex-1 rounded-xl border py-4 text-center transition-all min-h-[52px] active:scale-[0.98] ${
                      rewardType === "points" ? "border-gray-900 bg-white" : "border-gray-200 bg-white hover:border-gray-300"
                    }`}
                  >
                    <Typography variant="body" level={3} className={rewardType === "points" ? "text-gray-900 font-semibold" : "text-gray-500"}>Points</Typography>
                    <Typography variant="body" level={4} className="text-gray-400 mt-0.5">Free to post</Typography>
                  </button>
                  <button
                    onClick={() => { hapticSelection(); setRewardType("usdc-v2"); setBounty(""); }}
                    className={`flex-1 rounded-xl border py-4 text-center transition-all min-h-[52px] active:scale-[0.98] ${
                      rewardType === "usdc-v2" ? "border-gray-900 bg-white" : "border-gray-200 bg-white hover:border-gray-300"
                    }`}
                  >
                    <Typography variant="body" level={3} className={rewardType === "usdc-v2" ? "text-gray-900 font-semibold" : "text-gray-500"}>USDC</Typography>
                    <Typography variant="body" level={4} className="text-gray-400 mt-0.5">Fund when accepted</Typography>
                  </button>
                </div>
              </div>
            )}
            {!CUSTODY_RETIRED && (
              <div>
                <Typography variant="label" level={2} className="text-gray-400 mb-2">Reward type</Typography>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => { hapticSelection(); setRewardType("points"); }}
                    className={`flex-1 rounded-xl border py-4 text-center transition-all min-h-[52px] active:scale-[0.98] ${
                      rewardType === "points" ? "border-gray-900 bg-white" : "border-gray-200 bg-white hover:border-gray-300"
                    }`}
                  >
                    <Typography variant="body" level={3} className={rewardType === "points" ? "text-gray-900 font-semibold" : "text-gray-500"}>Points</Typography>
                    <Typography variant="body" level={4} className="text-gray-400 mt-0.5">Free to post</Typography>
                  </button>
                  <button
                    onClick={() => { hapticSelection(); setRewardType("usdc"); }}
                    className={`flex-1 rounded-xl border py-4 text-center transition-all min-h-[52px] active:scale-[0.98] ${
                      rewardType === "usdc" ? "border-gray-900 bg-white" : "border-gray-200 bg-white hover:border-gray-300"
                    }`}
                  >
                    <Typography variant="body" level={3} className={rewardType === "usdc" ? "text-gray-900 font-semibold" : "text-gray-500"}>USDC</Typography>
                    <Typography variant="body" level={4} className="text-gray-400 mt-0.5">On-chain escrow</Typography>
                  </button>
                </div>
              </div>
            )}

            <div>
              <Typography variant="label" level={2} className="text-gray-400 mb-2">{rewardType === "points" ? "Points amount" : "Reward"}</Typography>
              <div className="flex items-center gap-3">
                {presets.map((amt) => (
                  <button
                    key={amt}
                    onClick={() => { hapticSelection(); setBounty(amt); }}
                    className={`flex-1 rounded-xl border py-4 text-center transition-all min-h-[52px] active:scale-[0.98] ${
                      bounty === amt ? "border-gray-900 bg-white" : "border-gray-200 bg-white hover:border-gray-300"
                    }`}
                  >
                    <Typography variant="number" level={3} className={`whitespace-nowrap ${bounty === amt ? "text-gray-900" : "text-gray-500"}`}>{rewardType === "points" ? (
                      <>{amt}<span className="text-[13px] font-normal text-gray-400 ml-0.5">pts</span></>
                    ) : (
                      <><span className="text-[13px] font-normal text-gray-400 mr-0.5">$</span>{amt}</>
                    )}</Typography>
                  </button>
                ))}
                <div className="flex-1 flex items-center gap-1 bg-white border border-gray-200 rounded-xl px-3 py-4 min-h-[52px]">
                  {rewardType !== "points" && <span className="text-sm text-gray-400">$</span>}
                  <input
                    type="number"
                    placeholder="Other"
                    min={rewardType === "points" ? "1" : "0.10"}
                    max={rewardType === "points" ? "10" : undefined}
                    step={rewardType === "points" ? "1" : "0.50"}
                    value={!presets.includes(bounty) ? bounty : ""}
                    onChange={(e) => setBounty(e.target.value)}
                    className="flex-1 bg-transparent text-sm focus:outline-none placeholder:text-gray-400 w-12"
                  />
                  {rewardType === "points" && <span className="text-sm text-gray-400">pts</span>}
                </div>
              </div>
              {rewardType === "points" && <Typography variant="body" level={4} className="text-gray-400 mt-1.5">Points run from 1 to 10.</Typography>}
            </div>

            {/* Funder incentive: you earn points for bringing real USDC demand,
                credited on completion. Amber = points (design system). Hints at
                future point utility without over-promising a token. */}
            {rewardType === "usdc" && fundingRewardPoints(parseFloat(bounty) || 0) > 0 && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex items-start gap-3">
                <span className="text-amber-600 mt-0.5">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" /></svg>
                </span>
                <div>
                  <Typography variant="body" level={3} className="text-amber-700 font-semibold">
                    You&rsquo;ll earn {fundingRewardPoints(parseFloat(bounty) || 0)} pts
                  </Typography>
                  <Typography variant="body" level={4} className="text-amber-700/70 mt-0.5">
                    Credited when your favour is completed &mdash; your reward for funding real demand. Points are your early stake in FAVOUR, and they&rsquo;ll mean more soon.
                  </Typography>
                </div>
              </div>
            )}

            {/* Reward + escrow explainer (the paid header above already says it) */}
            {!paid && <div className="bg-white border border-gray-200 rounded-xl p-4">
              <div className="flex items-start gap-3">
                <span className="text-gray-900 mt-0.5">
                  {rewardType === "points" ? (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" /></svg>
                  ) : isInWorld ? (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>
                  ) : (
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" /></svg>
                  )}
                </span>
                <div>
                  {rewardType === "points" ? (
                    <>
                      <Typography variant="body" level={3} className="text-gray-700 font-medium">Points reward</Typography>
                      <Typography variant="body" level={4} className="text-gray-400 mt-0.5">
                        No USDC needed. The runner earns points when AI verifies their proof. Great for low-stakes tasks and feedback.
                      </Typography>
                    </>
                  ) : rewardType === "usdc-v2" ? (
                    <>
                      <Typography variant="body" level={3} className="text-gray-700 font-medium">Nothing is charged now</Typography>
                      <Typography variant="body" level={4} className="text-gray-400 mt-0.5">
                        When someone accepts, you fund the verified escrow from your wallet. {v2Rail?.disclosure || "Released when you confirm completion. Auto-refundable to you after the deadline."}
                      </Typography>
                    </>
                  ) : isInWorld ? (
                    <>
                      <Typography variant="body" level={3} className="text-gray-700 font-medium">Your USDC goes to escrow</Typography>
                      <Typography variant="body" level={4} className="text-gray-400 mt-0.5">
                        Held in a smart contract. Released to the runner when AI verifies their proof. Returned to you if no one completes it in 24h.
                      </Typography>
                    </>
                  ) : (
                    <>
                      <Typography variant="body" level={3} className="text-gray-700 font-medium">Funding requires World App</Typography>
                      <Typography variant="body" level={4} className="text-gray-400 mt-0.5">
                        Your task will be posted but unfunded. Open it in World App to deposit USDC and make it live.
                      </Typography>
                    </>
                  )}
                </div>
              </div>
            </div>}
          </div>
        )}

        {/* STEP 3 - Confirmation / live */}
        {step === 3 && (
          <div className="flex-1 px-6 py-5 flex flex-col items-center justify-center gap-5 text-center">
            <div className="w-16 h-16 rounded-full bg-success-100 flex items-center justify-center animate-[checkPop_0.5s_ease-out]">
              <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="rgb(var(--success-600))" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" />
              </svg>
            </div>
            <div className="flex flex-col items-center gap-1">
              <Typography variant="heading" level={3} className="text-gray-900">Your favour is live</Typography>
              <Typography variant="body" level={3} className="text-gray-400 max-w-[260px]">
                {rewardType === "usdc-v2"
                  ? "Send it to someone who can help. When they accept, you fund it from your World wallet. Nothing is charged until then."
                  : rewardType !== "points" && !escrowSuccess
                  ? "Posted unfunded. Open it in World App to deposit USDC and activate it."
                  : "Runners can pick it up now. You'll be notified when someone completes it."}
              </Typography>
            </div>
            <div className="bg-white border border-gray-200 rounded-2xl px-5 py-4 w-full max-w-[320px] flex items-center justify-between">
              <Typography variant="body" level={3} className="text-gray-700 text-left flex-1 pr-3 line-clamp-2">{description}</Typography>
              <RewardBadge task={rewardPreview} />
            </div>
            {escrowSuccess && (
              <a
                href={`https://worldscan.org/tx/${escrowSuccess}`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sm text-gray-900 underline underline-offset-2"
              >
                View escrow transaction
              </a>
            )}
          </div>
        )}
      </div>

      {/* Footer action bar (per step). mt-auto pins it to the bottom of the
          available space so a short step doesn't leave the CTA floating mid-screen. */}
      <div className="mt-auto px-6 pb-8 pt-2" style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 24px)" }}>
        {txError && (
          <div className="mb-4 bg-error-100 border border-error-200 rounded-xl p-4 flex items-center justify-between">
            <Typography variant="body" level={3} className="text-error-700 font-medium">{txError}</Typography>
            <button onClick={() => setTxError(null)} className="min-w-[44px] min-h-[44px] flex items-center justify-center" aria-label="Dismiss error">
              <Typography variant="body" level={3} className="text-error-400">&#x2715;</Typography>
            </button>
          </div>
        )}

        {step === 1 && (
          <Button onClick={() => goTo(2)} disabled={!canDescribe} variant="primary" fullWidth size="lg">
            Continue
          </Button>
        )}

        {step === 2 && (
          <LiveFeedback state={submitting ? "pending" : undefined}>
            <Button
              onClick={handleSubmit}
              disabled={!isValid || submitting}
              variant="primary"
              fullWidth
              size="lg"
            >
              {/* INCIDENT 2026-07-31: this label read "Post & Fund" for usdc-v2
                  while the v2 flow deliberately moves NO money at post time
                  (funding happens at claimant-accept). The poster believed he
                  had funded; the chain showed nothing. The label must promise
                  exactly what the tap does. */}
              {submitting ? "Posting..." : rewardType === "points" ? `Post - ${bounty || "0"} pts` : rewardType === "usdc-v2" ? `Post - fund $${bounty || "0"} on accept` : isInWorld ? `Post & Fund $${bounty || "0"} USDC` : "Post Favour"}
            </Button>
          </LiveFeedback>
        )}

        {step === 3 && postedId && (() => {
          const path = `/?task=${encodeURIComponent(postedId)}`;
          const share = async () => {
            // Inside World App the universal link opens this favour; elsewhere, this site.
            const url = worldAppUrl(path) ?? `${window.location.origin}${path}`;
            try {
              if (navigator.share) { await navigator.share({ title: "FAVOUR", text: description, url }); setShareNote("Share sheet opened."); }
              else if (navigator.clipboard) { await navigator.clipboard.writeText(url); setShareNote("Link copied."); }
              else setShareNote("Open the favour and copy its link.");
            } catch { setShareNote("Share cancelled. Your favour is still live."); }
          };
          return (
            <div className="mb-3 flex flex-col gap-2">
              {shareNote && <p role="status" className="text-[13px] text-gray-600 text-center">{shareNote}</p>}
              <Button onClick={share} variant="primary" fullWidth size="lg">Share this favour</Button>
              <a href={path} className="flex min-h-12 items-center justify-center rounded-full border border-gray-300 text-[14px] font-semibold text-gray-900">Open this favour</a>
            </div>
          );
        })()}
        {step === 3 && (
          <Button onClick={onDone} variant={postedId ? "secondary" : "primary"} fullWidth size="lg">
            Back to feed
          </Button>
        )}
      </div>
    </div>
  );
}

function SubmitProof({
  task,
  userId,
  onDone,
  onCancel,
  onCreateTask,
  onJudge,
  onReauth,
  onWelcome,
  projectReviewReturn,
  initialNote,
}: {
  task: Task;
  userId: string | null;
  // "Discover more favours": the way on after a proof has been sent.
  onDone: () => void;
  // Leaving BEFORE anything is sent. Never offered after a submission
  // (2026-10-05, Oscar: "Upload a photo and then I have to cancel? After I
  // submit?").
  onCancel: () => void;
  // Set when the proof was opened from the Welcome list: back to that list.
  onWelcome?: () => void;
  projectReviewReturn?: boolean;
  initialNote?: string;
  // Re-authentication, threaded down here on 2026-09-20 with the session gate.
  // verify-proof now refuses a submission whose session is gone, and the person
  // has ALREADY done the favour and taken the photo by the time we find out.
  // Bouncing them back to the board at that moment is the identity dead end the
  // release acceptance forbids, so the signature is requested in place and the
  // same proof is resubmitted once, still in state.
  onReauth?: () => void | Promise<void>;
  onCreateTask?: () => void;
  // Where a user goes when they have run out of work. See the churn-moment
  // comment in src/lib/seed-caps.ts.
  onJudge?: () => void;
}) {
  const MAX_PHOTOS = 3;
  // A points favour is a quick ask: one answer or one photo, one Submit, the
  // exact points back. The checklist, tier badge and "proof" wording stay on
  // paid favours, where the evidence decides whether real money moves.
  // Campaign tasks keep the full screen: their rules differ (no human appeal).
  const quick = task.rewardType === "points" && !isFunded(task) && !task.campaignId;
  const [proofCode, setProofCode] = useState("");
  const [proofCodePrompt, setProofCodePrompt] = useState<string | null>(null);
  const [proofNote, setProofNote] = useState(initialNote ?? "");
  const [proofConsent, setProofConsent] = useState(false);
  const [noteRestored, setNoteRestored] = useState<string | null>(null);
  useEffect(() => {
    if (!userId) return;
    try { setProofNote(initialNote || localStorage.getItem(`favour:proof-draft:${userId}:${task.id}`) || ''); } catch {}
    setNoteRestored(`${userId}:${task.id}`);
  }, [task.id, task.companyCampaignId, userId, initialNote]);
  useEffect(() => {
    if (!userId || noteRestored !== `${userId}:${task.id}`) return;
    try { if (proofNote) localStorage.setItem(`favour:proof-draft:${userId}:${task.id}`, proofNote); else localStorage.removeItem(`favour:proof-draft:${userId}:${task.id}`); } catch {}
  }, [proofNote, noteRestored, task.id, task.companyCampaignId, userId]);

  // A COMPANY CAMPAIGN PIECE (2026-09-21 walk of "Filipino Lokal"): the proof step
  // showed the whole brief as one heading, with the actual instruction last, asked to
  // "Type your answer" for a piece whose proof is a link, and said nothing about
  // review or reward. The campaign is read so the step can say what to do, what to
  // send, and what happens next. If the read fails, the plain description stays.
  const [pieceCampaign, setPieceCampaign] = useState<PublicCompanyCampaign | null>(null);
  const [briefOpen, setBriefOpen] = useState(false);
  useEffect(() => {
    if (!task.companyCampaignId) return;
    let live = true;
    fetch(`/api/campaigns/company/${encodeURIComponent(task.companyCampaignId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live && d?.campaign) setPieceCampaign(d.campaign); })
      .catch(() => {});
    return () => { live = false; };
  }, [task.companyCampaignId]);
  const pieceKind: PieceKind | null = pieceCampaign
    ? (PIECE_KINDS.find((k) => pieceCampaign.pieceTaskIds?.[k] === task.id) ?? null)
    : null;
  const mediaScope = proofMediaScope(task.id, userId, task.companyCampaignId);
  const [mediaSelection, setMediaSelection] = useState<{ scope: string; images: ProofMedia[] }>(() => ({ scope: mediaScope, images: [] }));
  const images = proofMediaForScope(mediaSelection, mediaScope);
  const setImages = useCallback((next: ProofMedia[]) => setMediaSelection({ scope: mediaScope, images: next }), [mediaScope]);
  const [mediaBusy, setMediaBusy] = useState(false);
  useEffect(() => { setMediaSelection({ scope: mediaScope, images: [] }); setMediaBusy(false); }, [mediaScope]);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<{ verdict: string; reasoning: string; locationVerified?: boolean; distanceKm?: number; escrowReleaseTxHash?: string | null; payoutWaiting?: boolean; nextAction?: string | null; pointsAwarded?: number | null; streakBonus?: number; tip?: string | null; proofSaved?: ProofSaved } | null>(null);
  const [proofCoords, setProofCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [precheckState, setPrecheckState] = useState<ProofPrecheckState | null>(null);
  const firstProofImage = images[0]?.base64 ?? null;
  const precheckIdentity = useMemo(() => makeProofPrecheckIdentity(
    mediaScope, task.description, firstProofImage, proofConsent, !!result || submitting || mediaBusy,
  ), [mediaScope, task.description, firstProofImage, proofConsent, result, submitting, mediaBusy]);
  const visiblePrecheck = currentProofPrecheck(precheckState, precheckIdentity);
  const preCheck = visiblePrecheck?.assessment ?? null;
  const preChecking = visiblePrecheck?.loading ?? false;

  useEffect(() => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => setProofCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => {},
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }, []);

  useEffect(() => {
    if (!precheckIdentity) { setPrecheckState(null); return; }
    return startProofPrecheck(precheckIdentity, setPrecheckState);
  }, [precheckIdentity]);

  const handleSubmit = async () => {
    if (mediaBusy || (proofCodePrompt && !proofCode.trim()) || !proofConsent || images.length === 0 && !proofNote.trim()) return;
    hapticMedium();
    setSubmitting(true);

    const proofImages = images.map((img) => img.base64);

    const send = () =>
      fetch("/api/verify-proof", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          proofConsent,
          ...(proofCode.trim() ? { claimCode: proofCode.trim() } : {}),
          taskId: task.id,
          submitter: userId || task.claimant,
          proofImageBase64: proofImages[0] || null,
          proofImages: proofImages.length > 0 ? proofImages : [],
          proofNote: proofNote || null,
          lat: proofCoords?.lat || null,
          lng: proofCoords?.lng || null,
        }),
      });

    try {
      let res = await send();

      // `reauth_required` means the session expired, not that the proof is bad.
      // One signature, then the SAME proof goes again. Only once: a loop here
      // would ask a person who declined to keep declining.
      if ((res.status === 401 || res.status === 403) && onReauth) {
        const peek = await res.clone().json().catch(() => ({} as Record<string, unknown>));
        if (peek.code === "reauth_required") {
          await onReauth();
          res = await send();
        }
      }

      // The checking service did not judge the proof. That is not a verdict on
      // it, so it gets its own state. The words are the server's; the fallback is
      // the same sentence, never a promise of when it will work.
      if (res.status === 503) {
        const down = await res.clone().json().catch(() => ({} as Record<string, unknown>));
        if (down.code === "check_unavailable") {
          setResult({ verdict: "unavailable", reasoning: typeof down.error === "string" ? down.error : CHECK_UNAVAILABLE_ERROR, proofSaved: readProofSaved(down.proofSaved) });
          setSubmitting(false);
          hapticSelection();
          return;
        }
      }

      if (!res.ok) {
        // The server writes actionable rejections (daily cap with reset info,
        // verification-tier requirements, already-claimed). Show them verbatim —
        // a generic "try again" tells users to retry actions that fail forever.
        const err = await res.json().catch(() => ({} as Record<string, unknown>));
        if (err.requiresCode === true) {
          setProofCodePrompt(proofCode ? "That code did not match. Try again." : "Enter the access code for this favour.");
          setSubmitting(false);
          return;
        }
        const serverMsg =
          (typeof err.message === "string" && err.message) ||
          (typeof err.error === "string" && err.error) ||
          "We couldn't process your submission just now. Your proof wasn't judged. Please try again.";
        setResult({
          verdict: "error",
          reasoning: serverMsg,
          nextAction: typeof err.nextAction === "string" ? err.nextAction : null,
        });
        setSubmitting(false);
        hapticError();
        return;
      }

      const data = await res.json();
      if (data.verification?.verdict === "pass" && userId) { try { localStorage.removeItem(`favour:proof-draft:${userId}:${task.id}`); } catch {} }
      const v = data.verification || {};
      setResult({
        verdict: String(v.verdict || "fail"),
        reasoning: String(v.reasoning || "No reasoning provided"),
        tip: typeof data.personTip === "string" ? data.personTip : null,
        locationVerified: data.locationVerified,
        distanceKm: data.distanceKm,
        escrowReleaseTxHash: data.escrowReleaseTxHash || null,
        payoutWaiting: data.payoutWaiting === true,
        pointsAwarded: typeof data.pointsAwarded === "number" ? data.pointsAwarded : null,
        streakBonus: typeof data.streakBonus === "number" ? data.streakBonus : 0,
      });
      setSubmitting(false);

      if (data.verification.verdict === "pass") {
        hapticSuccess();
        // No auto-navigate: the pass panel is the reward moment and carries the
        // Share CTA — let the user leave when they're done reading it.
      } else if (data.verification.verdict === "fail") {
        hapticError();
      } else {
        hapticSelection();
      }
    } catch {
      setResult({ verdict: "error", reasoning: "Network hiccup. Your proof wasn't judged. Please try again." });
      setSubmitting(false);
      hapticError();
    }
  };

  return (
    <div className="flex flex-col h-[calc(100dvh-5rem)] max-w-lg mx-auto w-full">
      <TopBar
        // A company campaign piece is a contribution, not an answer to a question
        // (2026-09-21 walk of Filipino Lokal): the title names what is being made.
        title={pieceKind ? "Your piece" : quick ? (tierRequiresPhoto(task.category) ? "Photo" : "Answer") : "Submit proof"}
        // Cancel exists only before anything is sent. Once a proof is in (accepted
        // or waiting on a review) there is nothing to cancel, and the way on is
        // the main button in the result panel. A proof that did not go through
        // (rejected, not sent, not checked) gets a plain Back.
        startAdornment={
          !result
            ? (submitting ? undefined : <Button variant="tertiary" size="sm" onClick={onCancel}>Cancel</Button>)
            : (result.verdict === "pass" || result.verdict === "flag")
              ? undefined
              : <Button variant="tertiary" size="sm" onClick={onCancel}>Back</Button>
        }
      />

      <div className="flex-1 overflow-y-auto px-6 py-6 pb-[calc(env(safe-area-inset-bottom,0px)+32px)] flex flex-col gap-5">
        {/* THE ENTRY FORM LEAVES WHEN A RESULT ARRIVES (2026-10-05). Measured in a
            real browser at 390 x 844: after a proof was sent, the whole brief,
            the answer box and the photo picker stayed above the result, so the
            main "Discover more favours" button sat at y 832 to 880, behind the
            bottom navigation. The result is now the first thing on the screen.
            The note and the photos stay in state, so "Try again" and "Send a
            new proof" bring the form back with what was entered. */}
        {/* Task context with tier badge. Also hidden while the proof is being
            checked, so the "Checking" state is on screen and not below the form. */}
        {!result && !submitting && (() => {
          const tier = getTaskTier(task.category);
          const tc = TIER_CONFIG[tier];
          const instructions = proofInstructions(task);
          const needsPhoto = tierRequiresPhoto(task.category);
          if (quick) {
            return (
              <>
                {pieceCampaign && pieceKind ? (
                  <div className="flex flex-col gap-3">
                    <div>
                      <p className="text-[11px] font-semibold text-gray-500 tracking-wide uppercase">{pieceCampaign.company} &middot; company campaign &middot; {rewardLabel(task)}</p>
                      <CompanyTrust c={pieceCampaign} className="mt-1.5" />
                      <ProductLine c={pieceCampaign} className="mt-2" />
                      <p className="text-[24px] font-bold text-gray-900 leading-[1.15] tracking-tight mt-1.5 break-words">{PIECE_LABEL[pieceKind]}</p>
                      <p className="text-[16px] font-medium text-gray-900 leading-snug mt-2 break-words">{PIECE_ASK[pieceKind]}</p>
                    </div>
                    <div className="rounded-2xl bg-white border border-gray-200 px-4 py-3">
                      <p className="text-[12px] font-semibold text-gray-900">The brief</p>
                      <p className={`text-[14px] text-gray-700 leading-snug mt-1 break-words ${briefOpen ? "" : "line-clamp-3"}`}>{pieceCampaign.brief}</p>
                      <button type="button" onClick={() => setBriefOpen((v) => !v)} className="mt-1 min-h-[40px] text-[13px] font-semibold text-gray-900">
                        {briefOpen ? "Show less" : "Read the brief"}
                      </button>
                    </div>
                    <div className="rounded-2xl bg-gray-100 px-4 py-3">
                      <p className="text-[12px] font-semibold text-gray-900">What happens next</p>
                      <ul className="mt-1 flex flex-col gap-1 text-[13px] text-gray-700 leading-snug">
                        <li>{pieceCampaign.reviewRule === "ai_and_jury" ? "An AI checks your proof. If it flags a photo proof, human judges can clear it." : "An AI checks your proof."}</li>
                        <li>Accepted: <span className="font-semibold text-gray-900">+{pieceCampaign.rewardPerPiecePoints} points</span>, shown in History under {pieceCampaign.company}. Rejected: you see why.</li>
                        {pieceCampaign.reviewWithinHours && <li>The company will respond within {pieceCampaign.reviewWithinHours} hours after review. Return to History to read its answer.</li>}
                        <li>Your written draft is saved on this device for this account and piece. Photos must be selected again after leaving.</li>
                        <li>This pays points only. The {pieceCampaign.proposedPoolUsdc} USDC pool is proposed, not funded.</li>
                      </ul>
                    </div>
                  </div>
                ) : (
                  <div>
                    <p className="text-[10px] font-semibold text-amber-700 tracking-wide uppercase">Points favour &middot; {rewardLabel(task)}</p>
                    <p className="text-[22px] font-bold text-gray-900 leading-[1.2] tracking-tight mt-2 break-words">{task.description}</p>
                    {!isRemoteLocation(task.location) && (
                      <p className="text-[13px] text-gray-500 mt-1.5 break-words">At {task.location}</p>
                    )}
                  </div>
                )}
                {needsPhoto ? (
                  <div>
                    <ProofMediaPicker key={mediaScope} images={images} onChange={setImages} onBusyChange={setMediaBusy} maxPhotos={MAX_PHOTOS} />

                    <input
                      type="text"
                      placeholder="Add a line about it (optional)"
                      value={proofNote}
                      onChange={(e) => setProofNote(e.target.value)}
                      className="mt-3 w-full bg-white border border-gray-200 rounded-xl px-4 py-3 text-[15px] focus:outline-none focus:border-gray-400 placeholder:text-gray-400 min-h-[44px]"
                    />
                  </div>
                ) : (
                  <div>
                    <textarea
                      placeholder={pieceKind ? PIECE_PROOF_HINT[pieceKind] : "Type your answer"}
                      value={proofNote}
                      onChange={(e) => setProofNote(e.target.value)}
                      rows={4}
                      className="w-full rounded-2xl focus:outline-none placeholder:text-gray-400"
                      style={{ fontSize: 16, padding: "12px 16px", border: "1px solid var(--favour-border)", background: "var(--favour-field)", resize: "none" }}
                    />
                    <ProofMediaPicker key={mediaScope} images={images} onChange={setImages} onBusyChange={setMediaBusy} maxPhotos={MAX_PHOTOS} />
                  </div>
                )}
              </>
            );
          }
          return (
            <>
              <div className="bg-white border border-gray-200 rounded-2xl p-4">
                <div className="flex items-center justify-between mb-2">
                  {/* The tier badge ("Full effort · 30+ min") is an estimate made for
                      paid favours, where the tier sets who may take the money. On
                      a points favour it was only a wrong guess: the Welcome
                      "photo your first drink" read 30+ min. A points favour that
                      takes this layout says what it is and gives no time. */}
                  {task.rewardType === "points" && !isFunded(task) ? (
                    <span className="text-[10px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded border border-gray-200 bg-gray-50 text-gray-600">
                      {task.welcomeSourceId || task.campaignId === WELCOME_CAMPAIGN_ID ? "Welcome favour" : "Points favour"}
                    </span>
                  ) : (
                    <span className={`text-[10px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded border ${tc.bg} ${tc.color}`}>
                      {tc.label} · {tc.time}
                    </span>
                  )}
                  <span className="text-xs font-medium text-gray-900">{rewardLabel(task)}</span>
                </div>
                <p className="text-sm font-medium leading-snug break-words text-gray-900">{task.description}</p>
                <div className="flex items-center gap-2 mt-2">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#9BA3AE" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                    <circle cx="12" cy="10" r="3" />
                  </svg>
                  <span className="text-xs text-gray-500">{task.location}</span>
                </div>
              </div>

              {/* Optional instructions retain their real content without another form card. */}
              <details className="proof-instructions">
                <summary>{instructions.short}</summary>
                <ol className="space-y-1.5">
                  {instructions.steps.map((step, i) => (
                    <li key={i} className="flex items-start gap-2 text-xs text-gray-500">
                      <span className="shrink-0 w-4 h-4 rounded-full bg-gray-200 flex items-center justify-center text-[9px] font-bold text-gray-500 mt-0.5">{i + 1}</span>
                      {step}
                    </li>
                  ))}
                </ol>
                <p className="text-[13px] mt-3">{instructions.tip}</p>
              </details>

              {/* LOW-FRICTION: text first, photo optional */}
              {!needsPhoto && (
                <>
                  <div>
                    <label className="text-xs text-gray-400 uppercase tracking-wider block mb-2">
                      Your response {task.category === "social" ? "(or paste link)" : ""}
                    </label>
                    <textarea
                      placeholder={task.category === "feedback" ? "Type your feedback here..." : task.category === "social" ? "Paste your post link or describe what you shared..." : "Write your response..."}
                      value={proofNote}
                      onChange={(e) => setProofNote(e.target.value)}
                      rows={4}
                      className="w-full bg-white border border-gray-200 rounded-xl px-4 py-3 text-sm focus:outline-none focus:border-gray-400 transition-colors placeholder:text-gray-400 resize-none"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-gray-400 uppercase tracking-wider block mb-2">
                      {task.category === "social" ? "Screenshot (recommended)" : "Photo (optional)"}
                    </label>
                    <ProofMediaPicker key={mediaScope} images={images} onChange={setImages} onBusyChange={setMediaBusy} maxPhotos={MAX_PHOTOS} />
                  </div>
                </>
              )}

              {/* HIGH-FRICTION: photo first, note secondary */}
              {needsPhoto && (
                <>
                  <div>
                    <label className="text-xs text-gray-400 uppercase tracking-wider block mb-2">
                      Photo proof ({images.length}/{MAX_PHOTOS}) — required
                    </label>
                    <ProofMediaPicker key={mediaScope} images={images} onChange={setImages} onBusyChange={setMediaBusy} maxPhotos={MAX_PHOTOS} />

                  </div>

                  <input
                    type="text"
                    placeholder="Add a note (optional)"
                    value={proofNote}
                    onChange={(e) => setProofNote(e.target.value)}
                    className="w-full bg-gray-50 border border-gray-200 rounded-xl px-4 py-3 text-sm focus:outline-none focus:border-gray-400 transition-colors placeholder:text-gray-400"
                  />
                </>
              )}

              {/* Location warning — skip entirely for remote/online favours */}
              {proofCoords && task.lat && task.lng && !isRemoteLocation(task.location) && (() => {
                const dist = haversineKm(proofCoords.lat, proofCoords.lng, task.lat!, task.lng!);
                if (dist <= 2) return null;
                return (
                  <div className="bg-warning-50 border border-warning-200 rounded-xl p-3 flex items-start gap-2.5">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#f59e0b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 mt-0.5">
                      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                      <line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
                    </svg>
                    <div>
                      <p className="text-xs font-medium text-warning-700">You&apos;re {formatDistance(dist)} from this task</p>
                      <p className="text-xs text-warning-600">Location is verified during review. Go to {task.location} before submitting.</p>
                    </div>
                  </div>
                );
              })()}
            </>
          );
        })()}

        {!result && !submitting && proofCodePrompt && (
          <label className="flex flex-col gap-2 text-sm text-gray-700">
            <span role="status">{proofCodePrompt}</span>
            <input aria-label="Access code" autoComplete="off" autoCapitalize="none" value={proofCode}
              onChange={(event) => setProofCode(event.target.value)} className="rounded-xl border border-gray-300 p-3" />
          </label>
        )}
        {!result && !submitting && <section className="proof-consent-panel" aria-label="Before you send">
          <h2>Before you send</h2>
          <p>Your photo and note will go to FAVOUR for an AI check and, when needed, human review. Submitted proofs can appear in task History. Remove private details and get permission from anyone shown.</p>
          <label><input type="checkbox" checked={proofConsent} onChange={(e) => setProofConsent(e.target.checked)} /> I agree to send this proof for review.</label>
          <a href="/privacy" target="_blank" rel="noopener noreferrer">How your proof is used</a>
          <p>Your written draft stays on this device. Photos are sent only after you agree; select them again if you leave.</p>
        </section>}
        {/* AI Pre-Check (auto-triggered) */}
        {!result && !submitting && (preChecking || preCheck) && (
          <div className="flex flex-col gap-2">
            {preChecking && (
              <div className="flex items-center justify-center gap-2 py-3">
                <div className="w-4 h-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" />
                <span className="text-xs text-gray-400">AI is checking your photo...</span>
              </div>
            )}

            {preCheck && (
              <div className={`p-3.5 rounded-xl border text-sm ${
                preCheck.likely === "pass"
                  ? "bg-green-50 border-green-200"
                  : preCheck.likely === "marginal"
                  ? "bg-yellow-50 border-yellow-200"
                  : "bg-red-50 border-red-200"
              }`}>
                <div className="flex items-center gap-2 mb-1.5">
                  {preCheck.likely === "pass" ? (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  ) : preCheck.likely === "marginal" ? (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#facc15" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                      <line x1="12" y1="9" x2="12" y2="13" />
                      <line x1="12" y1="17" x2="12.01" y2="17" />
                    </svg>
                  ) : (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#f87171" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  )}
                  <span className={`text-xs font-bold uppercase tracking-wider ${
                    preCheck.likely === "pass"
                      ? "text-green-600"
                      : preCheck.likely === "marginal"
                      ? "text-yellow-600"
                      : "text-red-600"
                  }`}>
                    {preCheck.likely === "pass"
                      ? "Looks good"
                      : preCheck.likely === "marginal"
                      ? "May need improvement"
                      : "Retake recommended"}
                  </span>
                </div>
                <p className="text-xs text-gray-500 leading-relaxed">{preCheck.assessment}</p>
              </div>
            )}
          </div>
        )}

        {/* Verification spinner */}
        {submitting && (
          <div className="flex flex-col items-center gap-4 py-8">
            <Spinner />
            <div className="text-center">
              <Typography variant="body" level={2}>{quick ? "Checking..." : "Verifying proof..."}</Typography>
              <Typography variant="body" level={4} className="text-gray-400 mt-1">
                {images.length > 0 ? `Looking at your photo${images.length > 1 ? "s" : ""}` : quick ? "Reading your answer" : "Reviewing your response"}
              </Typography>
            </div>
          </div>
        )}

        {/* Verdict result */}
        {result && (
          <div className={`p-5 rounded-2xl text-sm border ${
            result.verdict === "pass" ? "bg-green-50 border-green-200" :
            result.verdict === "flag" ? "bg-yellow-50 border-yellow-200" :
            result.verdict === "error" || result.verdict === "unavailable" ? "bg-gray-50 border-gray-200" :
            "bg-red-50 border-red-200"
          }`}>
            <div className="flex items-center gap-2 mb-2">
              {result.verdict === "pass" ? (
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                  <polyline points="22 4 12 14.01 9 11.01" />
                </svg>
              ) : result.verdict === "flag" ? (
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#facc15" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                  <line x1="12" y1="9" x2="12" y2="13" />
                  <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
              ) : result.verdict === "error" || result.verdict === "unavailable" ? (
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#9ca3af" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M1 4v6h6" />
                  <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
                </svg>
              ) : (
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#f87171" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <line x1="15" y1="9" x2="9" y2="15" />
                  <line x1="9" y1="9" x2="15" y2="15" />
                </svg>
              )}
              <span className={`font-bold text-lg tracking-tight ${
                result.verdict === "pass" ? "text-green-600" :
                result.verdict === "flag" ? "text-yellow-600" :
                result.verdict === "error" || result.verdict === "unavailable" ? "text-gray-600" :
                "text-red-600"
              }`}>
                {/* A flag's headline comes from reviewPathFor, so it only says a
                    person will look when a person can open this exact proof. */}
                {result.verdict === "flag"
                  ? reviewPathFor(task, images.length > 0, pieceCampaign?.reviewRule ?? null, proofNote.trim().length > 0).headline
                  : result.verdict === "unavailable"
                    ? "Not checked"
                    : (result.verdict === "pass" ? "Accepted" : result.verdict === "error" ? "Not sent" : "Not accepted")}
              </span>
            </div>
            {/* A fail shows the person's tip, in plain words, not the judge-facing
                reasoning, which talks ABOUT them ("the claimant") and can read as
                a put-down (2026-09-22). */}
            {result.verdict === "fail" && result.tip ? (
              <p className="text-[15px] text-gray-900 leading-snug">{result.tip}</p>
            ) : (
              <p className="text-xs text-gray-500 leading-relaxed">{String(result.reasoning)}</p>
            )}
            {result.locationVerified !== undefined && result.locationVerified !== null && !isRemoteLocation(task.location) && (
              <div className="flex items-center gap-1.5 mt-2">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke={result.locationVerified ? "#4ade80" : "#f59e0b"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                  <circle cx="12" cy="10" r="3" />
                </svg>
                <span className={`text-xs font-medium ${result.locationVerified ? "text-green-600" : "text-yellow-600"}`}>
                  {result.locationVerified ? "Location verified" : "Location not confirmed"}
                  {result.distanceKm !== undefined && result.distanceKm !== null && (
                    <span className="text-gray-400 font-normal"> · {result.distanceKm < 1 ? `${Math.round(result.distanceKm * 1000)}m` : `${result.distanceKm.toFixed(1)}km`} from task</span>
                  )}
                </span>
              </div>
            )}
            {result.verdict === "pass" && (
              <div className="mt-3 pt-3 border-t border-green-200 flex flex-col gap-2">
                {task.rewardType === "points" ? (
                  // The number the server actually wrote, not the advertised price
                  // re-derived here. They differ the moment a streak bonus lands,
                  // and a result screen that disagrees with History is the exact
                  // thing this release is closing. The advertised value is only a
                  // fallback for an older response with no pointsAwarded field.
                  <p className="font-semibold text-sm text-amber-600">
                    {typeof result.pointsAwarded === "number" ? `+${result.pointsAwarded} points recorded` : "Accepted. Points confirmation pending."}
                    {result.streakBonus ? ` (${result.pointsAwarded! - result.streakBonus} for the favour, +${result.streakBonus} streak)` : ""}
                  </p>
                ) : result.escrowReleaseTxHash ? (
                  <a
                    href={`https://worldscan.org/tx/${result.escrowReleaseTxHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-2 text-sm font-semibold text-green-600 underline underline-offset-2"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" />
                    </svg>
                    ${task.bountyUsdc} USDC sent! View transaction
                  </a>
                ) : result.payoutWaiting ? (
                  <p className="font-semibold text-sm text-gray-700">{PAYOUT_WAITING_TEXT}</p>
                ) : task.escrowTxHash ? (
                  <p className="text-sm font-semibold text-warning-600 flex items-center gap-2">
                    <span className="w-3 h-3 border-2 border-warning-500 border-t-transparent rounded-full animate-spin" />
                    Proof accepted. Waiting for the poster to release payment. No payment is confirmed yet.
                  </p>
                ) : (
                  <p className="font-semibold text-sm text-gray-700">Proof accepted. No payment is confirmed.</p>
                )}
                <div className="flex flex-col gap-2">
                  {/* Discover more favours is the main action on every sent proof
                      (acceptance walk, 5 Oct). The next Welcome favour is second. */}
                  <button
                    onClick={() => { hapticTap(); onDone(); }}
                    className="w-full min-h-[48px] flex items-center justify-center gap-2 rounded-2xl border border-gray-900 bg-gray-900 hover:bg-gray-800 transition-all text-[15px] text-white font-semibold active:scale-[0.98]"
                  >
                    Discover more favours
                  </button>
                  {task.companyCampaignId && <a href={projectReviewReturn ? `/?campaign=project-reviews&project=${encodeURIComponent(task.companyCampaignId)}` : `/?campaign=${encodeURIComponent(task.companyCampaignId)}`} className="w-full min-h-[48px] flex items-center justify-center rounded-2xl border border-gray-300 bg-white text-[15px] text-gray-900 font-semibold">Return to campaign</a>}
                  {onWelcome && (
                    <button
                      onClick={() => { hapticTap(); onWelcome(); }}
                      className="w-full min-h-[48px] rounded-2xl border border-gray-300 bg-white text-[15px] text-gray-900 font-semibold active:scale-[0.98] transition-all"
                    >
                      Next Welcome favour
                    </button>
                  )}
                  <button
                    onClick={() => {
                      hapticTap();
                      shareTask({
                        taskDescription: task.description,
                        bountyUsdc: task.bountyUsdc,
                        verdict: "pass",
                        taskId: task.id,
                        rewardType: task.rewardType,
                        funded: task.onChainId !== null || !!task.escrowTxHash,
                      });
                    }}
                    className="w-full min-h-[48px] flex items-center justify-center gap-2 rounded-2xl border border-gray-300 bg-white transition-all text-[15px] font-semibold text-gray-900 active:scale-[0.98]"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="18" cy="5" r="3" />
                      <circle cx="6" cy="12" r="3" />
                      <circle cx="18" cy="19" r="3" />
                      <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                      <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                    </svg>
                    Share
                  </button>
                  <button
                    onClick={() => { hapticTap(); onCreateTask ? onCreateTask() : onDone(); }}
                    className="w-full min-h-[48px] flex items-center justify-center gap-2 rounded-2xl border border-gray-300 bg-white transition-all text-[15px] text-gray-900 font-semibold active:scale-[0.98]"
                  >
                    + Post a favour
                  </button>
                </div>
              </div>
            )}
            {result.verdict === "flag" && (() => {
              // SENT, and what happens next, from the same gates the server uses.
              // The main action is the way on. There is no Cancel: the proof is in.
              const path = reviewPathFor(task, images.length > 0, pieceCampaign?.reviewRule ?? null, proofNote.trim().length > 0);
              return (
                <div className="mt-3 pt-3 border-t border-yellow-200 flex flex-col gap-2">
                  <p className="text-[14px] text-gray-900 leading-snug">{path.line}</p>
                  <button
                    onClick={() => { hapticTap(); onDone(); }}
                    className="mt-1 w-full min-h-[48px] rounded-2xl border border-gray-900 bg-gray-900 text-[15px] text-white font-semibold active:scale-[0.98] transition-all"
                  >
                    Discover more favours
                  </button>
                  {onWelcome && (
                    <button
                      onClick={() => { hapticTap(); onWelcome(); }}
                      className="w-full min-h-[48px] rounded-2xl border border-gray-300 bg-white text-[15px] text-gray-900 font-semibold active:scale-[0.98] transition-all"
                    >
                      Back to Welcome
                    </button>
                  )}
                  {path.follow === "history" && (
                    <a href="/history" className="w-full min-h-[48px] flex items-center justify-center rounded-2xl border border-gray-300 bg-white text-[15px] text-gray-900 font-semibold">
                      Follow the review in History
                    </a>
                  )}
                  <button
                    onClick={() => { setResult(null); setPrecheckState(null); }}
                    className="w-full min-h-[48px] rounded-2xl border border-gray-300 bg-white text-[15px] text-gray-900 font-semibold active:scale-[0.98] transition-all"
                  >
                    {path.humanReview ? "Send a different proof instead" : "Send a new proof"}
                  </button>
                </div>
              );
            })()}
            {result.verdict === "unavailable" && (
              <div className="mt-3 flex flex-col gap-2">
                {/* Where the proof is now, and what trying again can and cannot do.
                    No time is promised: nobody here knows when the service returns. */}
                <p className="text-[13px] leading-snug text-gray-700">{proofKeptLine(result.proofSaved ?? null)}</p>
                <p className="text-[13px] leading-snug text-gray-700">{TRY_AGAIN_LINE}</p>
                <button
                  onClick={() => { setResult(null); handleSubmit(); }}
                  className="w-full min-h-[48px] rounded-2xl border border-gray-900 bg-gray-900 text-[15px] text-white font-semibold active:scale-[0.98] transition-all"
                >
                  Try again
                </button>
                <button
                  onClick={() => { hapticTap(); onDone(); }}
                  className="w-full min-h-[48px] rounded-2xl border border-gray-300 bg-white text-[15px] text-gray-900 font-semibold active:scale-[0.98] transition-all"
                >
                  Discover more favours
                </button>
              </div>
            )}
            {/* A daily cap is not retryable — "Try Again" would fail identically
                until midnight. When the server names a next action, show that
                door instead. */}
            {result.verdict === "error" && result.nextAction === "jury" && onJudge && (
              <button
                onClick={() => { hapticTap(); onJudge(); }}
                className="mt-3 w-full py-2.5 rounded-xl bg-gray-900 text-white text-sm font-semibold active:scale-[0.98] transition-all"
              >
                Judge proofs instead
              </button>
            )}
            {result.verdict === "error" && result.nextAction !== "jury" && (
              <button
                onClick={() => { setResult(null); setPrecheckState(null); }}
                className="mt-3 w-full py-2.5 rounded-xl border border-gray-200 bg-white text-sm text-gray-700 font-medium active:scale-[0.98] transition-all"
              >
                Try Again
              </button>
            )}
            {result.verdict === "fail" && (
              <div className="mt-2 flex flex-col gap-2">
                {result.tip ? (
                  <p className="text-xs text-gray-500">No points were added. You can try again.</p>
                ) : quick && !tierRequiresPhoto(task.category) ? (
                  <p className="text-xs text-gray-500">No points were added. Answer the question directly and try again.</p>
                ) : (
                  <>
                    <p className="text-xs text-red-600 font-medium">How to improve:</p>
                    <ul className="text-xs text-gray-500 list-disc pl-4 space-y-0.5">
                      {!isRemoteLocation(task.location) && <li>Make sure you're at the exact location</li>}
                      <li>Take a clearer photo showing the requested detail</li>
                      <li>Add a note explaining what you found</li>
                    </ul>
                  </>
                )}
                <button
                  onClick={() => { setResult(null); setPrecheckState(null); }}
                  className="mt-1 w-full min-h-[48px] rounded-2xl border border-gray-900 bg-gray-900 text-[15px] text-white font-semibold active:scale-[0.98] transition-all"
                >
                  Try again
                </button>
                <button
                  onClick={() => { hapticTap(); onDone(); }}
                  className="w-full min-h-[48px] rounded-2xl border border-gray-300 bg-white text-[15px] text-gray-900 font-semibold active:scale-[0.98] transition-all"
                >
                  Discover more favours
                </button>
              </div>
            )}
          </div>
        )}
        {/* What was sent, read only and second to the result. */}
        {result && (
          <div className="rounded-2xl border border-gray-200 bg-white px-4 py-3">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">{result.verdict === "pass" || result.verdict === "flag" ? "You sent" : result.verdict === "unavailable" ? proofKeptLabel(result.proofSaved ?? null) : "Not sent yet"}</p>
            <p className="mt-1 text-[13px] leading-snug text-gray-600 line-clamp-2 break-words">{task.description}</p>
            {proofNote.trim() && <p className="mt-1.5 text-[14px] leading-snug text-gray-900 line-clamp-3 break-words">&ldquo;{proofNote.trim()}&rdquo;</p>}
            {images.length > 0 && <p className="mt-1 text-[13px] text-gray-600">{images.length} {images.length === 1 ? "photo" : "photos"}</p>}
          </div>
        )}
      </div>

      {!result && !submitting && (
        <div className="px-6 pb-8 pt-2" style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 32px)" }}>
          {(() => {
            const needsPhoto = tierRequiresPhoto(task.category);
            const hasContent = images.length > 0 || proofNote.trim().length > 0;
            const disabled = mediaBusy || !proofConsent || (!!proofCodePrompt && !proofCode.trim()) || (needsPhoto ? images.length === 0 : !hasContent);
            const label = quick
              ? "Submit"
              : needsPhoto
              ? (images.length > 0 ? "Submit for Verification" : "Add a photo to submit")
              : (proofNote.trim() ? "Submit Response" : "Write your response to submit");
            return (
              <Button onClick={handleSubmit} disabled={disabled} variant="primary" fullWidth size="lg">
                {label}
              </Button>
            );
          })()}
        </div>
      )}
    </div>
  );
}

function TaskTimeline({ task }: { task: Task }) {
  const steps = [
    { label: "Posted", done: true },
    { label: "Accepted", done: !!task.claimant },
    { label: "Proof", done: !!(task.proofImageUrl || task.proofNote) },
    {
      label: task.verificationResult?.verdict === "pass" ? "Verified" :
             task.verificationResult?.verdict === "flag" ? "Flagged" :
             task.verificationResult ? "Rejected" : "Review",
      done: !!task.verificationResult,
    },
    // "Paid" only where money moves. A points favour is credited, and calling it
    // paid reads as cash (review, 2026-09-21: company campaign pieces are points
    // with a proposed, unfunded pool, and must never read as payable USDC).
    { label: task.rewardType === "points" ? "Credited" : "Paid", done: task.rewardType === "points" ? task.status === "completed" : !!task.settlementTx },
  ];

  const doneCount = steps.filter(s => s.done).length;
  const progress = (doneCount / steps.length) * 100;
  const isFlagged = steps[3].label === "Flagged";
  const isRejected = steps[3].label === "Rejected";
  const barColor = isRejected ? "bg-red-500" : isFlagged ? "bg-yellow-500" : "bg-green-500";

  return (
    <div className="bg-white border border-gray-200 rounded-xl p-4">
      <div className="flex items-center justify-between mb-2">
        {steps.map((step, i) => (
          <span key={i} className={`text-[10px] font-medium ${step.done ? (isRejected && i === 3 ? "text-red-600" : isFlagged && i === 3 ? "text-yellow-600" : "text-green-600") : "text-gray-300"}`}>
            {step.label}
          </span>
        ))}
      </div>
      <div className="w-full h-1.5 bg-gray-100 rounded-full overflow-hidden">
        <div className={`h-full ${barColor} rounded-full transition-all duration-500`} style={{ width: `${progress}%` }} />
      </div>
    </div>
  );
}

type ThreadMessage = {
  id: string;
  sender: string;
  text: string;
  timestamp: string;
};

function TaskDetail({
  task,
  userId,
  onBack,
  onClaim,
  onSubmitProof,
  onReauth,
}: {
  task: Task;
  userId: string | null;
  onBack: () => void;
  onClaim: () => Promise<string | null>;
  onSubmitProof: () => void;
  onReauth?: () => void | Promise<void>;
}) {
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [claiming, setClaiming] = useState(false);
  const [claimNote, setClaimNote] = useState<string | null>(null);
  const [escrowRecord, setEscrowRecord] = useState<ChainEscrow>("loading");
  const [fundTried, setFundTried] = useState(false);
  const [currentTask, setCurrentTask] = useState(task);
  const [chatInput, setChatInput] = useState("");
  const [sending, setSending] = useState(false);
  const [showProofImage, setShowProofImage] = useState(false);
  const [swapToken, setSwapToken] = useState<SwapToken>("USDC");
  const [swapping, setSwapping] = useState(false);
  const [reEvaluating, setReEvaluating] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);
  const [disputing, setDisputing] = useState(false);
  // Cancel flow: two-tap confirm (native confirm() is suppressed in the World
  // App webview) + explicit error surfacing.
  const [cancelArmed, setCancelArmed] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [txSuccess, setTxSuccess] = useState<string | null>(null);
  const [funding, setFunding] = useState(false);
  const [paymentBusy, setPaymentBusy] = useState<"fund" | "pay" | null>(null);
  const [paymentNote, setPaymentNote] = useState<string | null>(null);
  const isClaimant = currentTask.claimant === userId;
  const isPoster = currentTask.poster === userId;
  const isParticipant = isClaimant || isPoster;
  const isFlagged = currentTask.verificationResult?.verdict === "flag" && currentTask.status === "claimed";
  const hasFollowUp = currentTask.aiFollowUp?.status === "pending";
  const paymentStep = simplePaymentStep(currentTask, userId);
  const payoutWaiting = (currentTask as Task & { payoutWaiting?: boolean }).payoutWaiting === true;
  const messagesEndRef = useCallback((node: HTMLDivElement | null) => {
    node?.scrollIntoView({ behavior: "smooth" });
  }, []);

  const fetchMessages = useCallback(async () => {
    const res = await fetch(`/api/tasks/${task.id}/messages`);
    const data = await res.json();
    setMessages(data.messages || []);
  }, [task.id]);

  const fetchTask = useCallback(async () => {
    const res = await fetch(`/api/tasks/${task.id}`);
    if (res.ok) {
      const data = await res.json();
      if (data.task) setCurrentTask(data.task);
    }
  }, [task.id]);

  useEffect(() => {
    fetchMessages();
    fetchTask();
    const interval = setInterval(() => { fetchMessages(); fetchTask(); }, 30_000); // 30s — was 5s
    return () => clearInterval(interval);
  }, [fetchMessages, fetchTask]);

  const sendMessage = async () => {
    if (!chatInput.trim() || !userId || sending) return;
    setSending(true);
    await fetch(`/api/tasks/${task.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sender: userId, text: chatInput.trim() }),
    });
    setChatInput("");
    setSending(false);
    fetchMessages();
  };

  // FAVOUR18: Accept answers on this screen. A signed-out visitor signs in first;
  // a refusal is shown here instead of on the board this view replaces.
  const acceptPaid = async () => {
    if (claiming) return;
    if (!userId) { await onReauth?.(); return; }
    setClaiming(true);
    setClaimNote(null);
    const refused = await onClaim();
    if (refused) setClaimNote(refused);
    else await fetchTask();
    setClaiming(false);
  };

  // Closed or held money: the escrow's own state, read from the chain by the server.
  // The task row alone can miss a deposit that confirmed late or a refund not yet booked.
  const closedPaid = currentTask.rewardType === "usdc-v2" && (paymentStep === "held" || paymentStep === "closed");
  useEffect(() => {
    if (!closedPaid) return;
    let live = true;
    setEscrowRecord("loading");
    fetch(`/api/escrow-v2?taskId=${currentTask.id}`)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d) => {
        if (!live) return;
        if (d?.readFailed) { setEscrowRecord("failed"); return; }
        const rec = d?.record;
        setEscrowRecord(rec ? { status: Number(rec.status), refundable: !!rec.refundable, deadline: String(rec.deadline) } : null);
      })
      .catch(() => { if (live) setEscrowRecord("failed"); });
    return () => { live = false; };
  }, [closedPaid, currentTask.id]);
  const money = currentTask.rewardType === "usdc-v2" ? closedMoney(paymentStep, escrowRecord) : (paymentStep === "closed" ? "none" : null);

  const movePayment = async (kind: "fund" | "pay") => {
    if (!userId || paymentBusy) return;
    const prepare = kind === "fund" ? "prepare-fund" : "prepare-release";
    const verify = kind === "fund" ? "verify-funded" : "verify-released";
    const doneKey = kind === "fund" ? "funded" : "released";
    setPaymentBusy(kind);
    if (kind === "fund") setFundTried(true);
    setPaymentNote(null);
    try {
      const prep = await fetch("/api/escrow-v2", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: prepare, taskId: currentTask.id, poster: userId, ...(kind === "pay" ? { recipient: currentTask.claimant, proofSubmissionId: currentTask.proofSubmissionId ?? null } : {}) }),
      });
      const body = await prep.json().catch(() => ({}));
      if (!prep.ok || !body.payload) {
        setPaymentNote(typeof body.error === "string" ? body.error : "The payment could not be prepared.");
        return;
      }
      if (!MiniKit.isInstalled()) {
        setPaymentNote("Open FAVOUR inside World App to confirm this payment.");
        return;
      }
      const signed = await MiniKit.sendTransaction(body.payload);
      if (!signed) {
        setPaymentNote("Not confirmed. Nothing moved.");
        return;
      }
      setPaymentNote("Signed. Waiting for World Chain to confirm it.");
      for (let i = 0; i < 12; i++) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const checked = await fetch("/api/escrow-v2", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: verify, taskId: currentTask.id }),
        });
        const result = await checked.json().catch(() => ({}));
        if (checked.ok && result[doneKey]) {
          setPaymentNote(kind === "fund" ? "Payment secured. The runner can start." : "Paid. This favour is done.");
          await fetchTask();
          return;
        }
      }
      setPaymentNote("World Chain has not confirmed it yet. Check again in a minute.");
    } catch {
      setPaymentNote("The payment did not complete. Nothing is shown as paid until World Chain confirms it.");
    } finally {
      setPaymentBusy(null);
    }
  };

  return (
    <div className="flex flex-col min-h-screen max-w-lg mx-auto w-full">
      <TopBar
        title="Favour Detail"
        startAdornment={
          <Button variant="tertiary" size="sm" onClick={onBack}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="15 18 9 12 15 6" />
            </svg>
            Back
          </Button>
        }
        endAdornment={<StatusBadge status={currentTask.status} />}
      />

      <div className="flex-1 px-6 py-6 flex flex-col gap-5 overflow-y-auto">
        {/* Task info */}
        <div className="min-w-0">
          <p className="font-semibold text-lg leading-snug break-words">{currentTask.description}</p>
          <div className="flex items-center gap-2 mt-2 flex-wrap">
            <svg className="shrink-0" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#9BA3AE" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
              <circle cx="12" cy="10" r="3" />
            </svg>
            <span className="text-xs text-gray-400 truncate max-w-[140px]">{currentTask.location}</span>
            <span className="text-xs text-gray-500 mx-0.5">·</span>
            <span className="text-xs font-semibold text-gray-900">{rewardLabel(currentTask)}</span>
            <span className="text-xs text-gray-500 mx-0.5">·</span>
            <span className="text-xs text-gray-400">{timeLeft(currentTask.deadline)}</span>
          </div>
        </div>

        {/* What to do */}
        {(currentTask.status === "open" || (currentTask.status === "claimed" && isClaimant)) && (
          <div className="bg-gray-50 border border-gray-200 rounded-xl p-4">
            <p className="text-xs text-gray-400 uppercase tracking-wider font-medium mb-2">What to do</p>
            <div className="flex flex-col gap-2">
              {proofInstructions(currentTask).steps.map((step, i) => (
                <div key={i} className="flex items-start gap-2.5">
                  <span className="w-5 h-5 rounded-full bg-white border border-gray-200 flex items-center justify-center shrink-0 mt-0.5">
                    <span className="text-xs font-bold text-gray-400">{i + 1}</span>
                  </span>
                  <span className="text-sm text-gray-600">{step}</span>
                </div>
              ))}
            </div>
            <p className="text-xs text-gray-400 mt-2">{proofInstructions(currentTask).tip}</p>
          </div>
        )}

        {/* Lifecycle timeline */}
        <TaskTimeline task={currentTask} />

        {payoutWaiting && currentTask.rewardType !== "usdc-v2" && (
          <p role="status" className="bg-white border border-gray-200 rounded-2xl p-4 text-sm text-gray-900">{PAYOUT_WAITING_TEXT}</p>
        )}

        {currentTask.rewardType === "usdc-v2" && paymentStep && (
          <section aria-label="Payment" className="bg-white border border-gray-200 rounded-2xl p-4 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm font-semibold text-gray-900">Payment</p>
              <span className="text-sm font-bold text-gray-900">${currentTask.bountyUsdc} USDC</span>
            </div>
            {paymentStep === "accept" && (
              <>
                <p className="text-xs text-gray-500">Accept first. The poster then secures the payment before you do the work.</p>
                <button type="button" disabled={claiming} onClick={acceptPaid} className="w-full min-h-[48px] rounded-xl bg-gray-900 text-white text-sm font-semibold disabled:opacity-50">{claiming ? "Accepting..." : userId ? "Accept paid favour" : "Sign in to accept"}</button>
                {claimNote && <p role="alert" className="text-xs text-gray-700">{claimNote}</p>}
              </>
            )}
            {paymentStep === "fund" && (
              <>
                <p className="text-xs text-gray-500">A person accepted. Secure their payment now so they can start.</p>
                <button type="button" disabled={paymentBusy !== null} onClick={() => movePayment("fund")} className="w-full min-h-[48px] rounded-xl bg-gray-900 text-white text-sm font-semibold disabled:opacity-50">
                  {paymentBusy === "fund" ? "Confirm in World App" : `Fund $${currentTask.bountyUsdc} USDC`}
                </button>
              </>
            )}
            {paymentStep === "prove" && (
              <>
                <p className="text-xs text-gray-500">Your payment is secured on World Chain. Do the favour, then send proof.</p>
                <button type="button" onClick={onSubmitProof} className="w-full min-h-[48px] rounded-xl bg-gray-900 text-white text-sm font-semibold">Send proof</button>
              </>
            )}
            {paymentStep === "pay" && (
              <>
                <p className="text-xs text-gray-500">The proof passed. One confirmation pays the runner and closes the favour.</p>
                <button type="button" disabled={paymentBusy !== null} onClick={() => movePayment("pay")} className="w-full min-h-[48px] rounded-xl bg-gray-900 text-white text-sm font-semibold disabled:opacity-50">
                  {paymentBusy === "pay" ? "Confirm in World App" : `Approve and pay $${currentTask.bountyUsdc}`}
                </button>
              </>
            )}
            {paymentStep === "wait" && (
              <p className="text-xs text-gray-500">
                {payoutWaiting
                  ? PAYOUT_WAITING_TEXT
                  : isClaimant && !currentTask.escrowTxHash
                  ? "Accepted. Wait until the poster secures the payment before you start."
                  : isClaimant && currentTask.pendingRelease
                    ? "Proof accepted. Waiting for the poster to pay."
                    : isPoster && currentTask.escrowTxHash
                      ? "Payment secured. You pay only after the proof passes."
                      : "Waiting for the next person in this favour."}
              </p>
            )}
            {paymentStep === "done" && <p className="text-xs text-gray-500">Payment settled. This favour is done.</p>}
            {money === "loading" && <p className="text-xs text-gray-500">Checking the payment on World Chain...</p>}
            {money === "none" && <p className="text-xs text-gray-500">This favour closed before it was funded. No money moved.</p>}
            {(money === "held" || money === "reclaim") && (isPoster ? (
              <>
                <p className="text-xs text-gray-500">
                  {money === "reclaim"
                    ? `Nobody was paid. Your $${currentTask.bountyUsdc} USDC is ready to come back to you.`
                    : `Nobody was paid. Your $${currentTask.bountyUsdc} USDC stays held on World Chain until ${typeof escrowRecord === "object" && escrowRecord ? new Date(Number(escrowRecord.deadline) * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "its deadline"}. Then you can reclaim it.`}
                </p>
                {money === "reclaim" && <a href={`/task/${currentTask.id}`} className="w-full min-h-[48px] rounded-xl bg-gray-900 text-white text-sm font-semibold flex items-center justify-center">Reclaim your USDC</a>}
              </>
            ) : (
              <p className="text-xs text-gray-500">This favour closed without a payment. The USDC goes back to the person who asked.</p>
            ))}
            {money === "refunded" && <p className="text-xs text-gray-500">{isPoster ? `Refunded. $${currentTask.bountyUsdc} USDC went back to your wallet.` : "Refunded. The USDC went back to the person who asked."}</p>}
            {money === "check" && (
              <>
                <p className="text-xs text-gray-500">We could not read this payment on World Chain. Open the payment page to see where the USDC is.</p>
                <a href={`/task/${currentTask.id}`} className="w-full min-h-[48px] rounded-xl border border-gray-300 text-sm font-semibold flex items-center justify-center">Open the payment page</a>
              </>
            )}
            {paymentNote && <p role="status" className="text-xs text-gray-600">{paymentNote}</p>}
          </section>
        )}

        {/* Transaction success banner */}
        {txSuccess && (
          <div className="bg-green-50 border border-green-200 rounded-xl p-3">
            <div className="flex items-center gap-2.5">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" />
              </svg>
              <div className="flex-1 min-w-0">
                <p className="text-xs text-green-600 font-medium">Transaction confirmed on World Chain</p>
                <p className="text-xs text-gray-400 font-mono truncate">{txSuccess}</p>
              </div>
            </div>
            <div className="flex items-center justify-between mt-2 pt-2 border-t border-green-200">
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-green-600 font-semibold">{rewardLabel(currentTask)}</span>
                <span className="text-xs text-gray-500 bg-gray-50 border border-gray-200 rounded px-1.5 py-0.5">Powered by World Chain</span>
              </div>
              <a
                href={`https://worldscan.org/tx/${txSuccess}`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs text-gray-900 underline underline-offset-2 shrink-0 min-h-[44px] flex items-center"
              >
                View on Explorer
              </a>
            </div>
          </div>
        )}

        {/* Escrow transaction link */}
        {currentTask.escrowTxHash && !txSuccess && (
          <div className="bg-gray-50 border border-gray-200 rounded-xl p-3 flex items-center gap-2.5">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="7" width="20" height="14" rx="2" ry="2" /><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16" />
            </svg>
            <div className="flex-1 min-w-0">
              <p className="text-xs text-gray-400 font-medium">Escrow deposit</p>
              <p className="text-xs text-gray-400 font-mono truncate">{currentTask.escrowTxHash}</p>
            </div>
            <a
              href={`https://worldscan.org/tx/${currentTask.escrowTxHash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-gray-900 underline underline-offset-2 shrink-0 min-h-[44px] flex items-center"
            >
              View on Explorer
            </a>
          </div>
        )}

        {/* Fund with USDC — retired. This was the last way for a user to put
            money INTO a first-party contract; custody is closed, so it never
            renders. encodeCreateTask also returns null now, so even if this
            gate were removed the transaction could not be built. */}
        {!CUSTODY_RETIRED && currentTask.status === "open" && (isPoster || currentTask.agent) && !currentTask.escrowTxHash && isMiniKit() && RELAY_ESCROW_ADDRESS && (
          <button
            disabled={funding}
            onClick={async () => {
              setFunding(true);
              try {
                const countBefore = await readTaskCount().catch(() => 0);
                const txPayload = encodeCreateTask(currentTask.description, currentTask.bountyUsdc, 24);
                if (!txPayload) { setFunding(false); return; }
                const result = await MiniKit.sendTransaction(txPayload);
                const hash = extractTxHash(result);
                if (hash) {
                  const onChainId = countBefore;
                  await fetch(`/api/tasks/${currentTask.id}`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ poster: userId, onChainId, escrowTxHash: hash }),
                  });
                  setCurrentTask(prev => ({ ...prev, onChainId, escrowTxHash: hash }));
                  setTxSuccess(hash);
                } else {
                  alert("Fund transaction failed. Please try again.");
                }
              } catch {
                alert("Fund transaction rejected by wallet.");
              }
              setFunding(false);
            }}
            className="w-full bg-gray-900 hover:bg-gray-900 text-white px-4 py-3 rounded-2xl text-sm font-semibold active:scale-[0.98] transition-all flex items-center justify-center gap-2 min-h-[44px]"
          >
            {funding ? "Funding..." : `Fund $${currentTask.bountyUsdc} USDC`}
          </button>
        )}

        {/* People */}
        <div className="flex items-center gap-3 bg-white rounded-xl p-3 border border-gray-200">
          <div className="flex items-center gap-2 flex-1 min-w-0">
            <div className="w-8 h-8 rounded-full bg-gray-100 flex items-center justify-center shrink-0">
              {currentTask.agent ? (
                <span className="text-sm">{currentTask.agent.icon}</span>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#666" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" />
                </svg>
              )}
            </div>
            <div className="min-w-0">
              <p className="text-xs text-gray-400">Posted by</p>
              <p className="text-sm font-medium truncate">
                {currentTask.agent ? currentTask.agent.name : shortId(currentTask.poster)}
              </p>
            </div>
          </div>
          {currentTask.claimant && (
            <>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#ccc" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
                <polyline points="9 18 15 12 9 6" />
              </svg>
              <div className="flex items-center gap-2 flex-1 min-w-0">
                <div className="w-8 h-8 rounded-full bg-green-50 flex items-center justify-center shrink-0">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#22c55e" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="12" cy="7" r="4" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <p className="text-xs text-gray-400">Doing it</p>
                  <div className="flex items-center gap-1">
                    <p className="text-sm font-medium truncate">{shortId(currentTask.claimant)}</p>
                    <VerificationBadge level={currentTask.claimantVerification} size="sm" />
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {/* The answer is the delivered favour for text requests. Show it even
            when there is no photo; the checker reasoning is a separate result. */}
        {(currentTask.proofNote || currentTask.proofImageUrl) && (
          <div className="rounded-2xl border border-gray-200 bg-white p-4">
            <p className="text-xs font-semibold text-gray-500">Submitted answer</p>
            {currentTask.proofNote && <p className="mt-2 whitespace-pre-wrap break-words text-[15px] leading-6 text-gray-900">{currentTask.proofNote}</p>}
            {currentTask.proofImageUrl && <button
              onClick={() => setShowProofImage(!showProofImage)}
              className="flex items-center gap-2 text-xs text-gray-600 font-medium min-h-[44px]"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21 15 16 10 5 21" />
              </svg>
              {showProofImage ? "Hide proof photo" : "View proof photo"}
            </button>}
            {currentTask.proofImageUrl && showProofImage && (
              <div className="mt-2 rounded-2xl overflow-hidden border border-gray-200">
                <img src={currentTask.proofImageUrl} alt="Proof" className="w-full max-h-80 object-cover" loading="lazy" />
              </div>
            )}
          </div>
        )}

        {/* Verification result */}
        {currentTask.verificationResult && (
          <div className={`p-4 rounded-2xl border ${
            currentTask.verificationResult.verdict === "pass" ? "bg-green-50 border-green-200" :
            currentTask.verificationResult.verdict === "flag" ? "bg-yellow-50 border-yellow-200" :
            "bg-red-50 border-red-200"
          }`}>
            <div className="flex items-center gap-2 mb-1.5">
              {currentTask.verificationResult.verdict === "pass" ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" />
                </svg>
              ) : currentTask.verificationResult.verdict === "flag" ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#facc15" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                  <line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#f87171" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" /><line x1="15" y1="9" x2="9" y2="15" /><line x1="9" y1="9" x2="15" y2="15" />
                </svg>
              )}
              <span className={`font-bold text-sm tracking-tight ${
                currentTask.verificationResult.verdict === "pass" ? "text-green-600" :
                currentTask.verificationResult.verdict === "flag" ? "text-yellow-600" :
                "text-red-600"
              }`}>
                {currentTask.verificationResult.verdict === "pass" ? "VERIFIED" : currentTask.verificationResult.verdict === "flag" ? "FLAGGED" : "REJECTED"}
              </span>
              {currentTask.claimantVerification && (
                <span className={`text-xs px-2 py-0.5 rounded-full border ml-1 ${
                  currentTask.claimantVerification === "orb" ? "text-gray-900 border-cyan-200 bg-cyan-50" :
                  currentTask.claimantVerification === "device" ? "text-gray-900 border-gray-200 bg-gray-100" :
                  "text-green-600 border-green-200 bg-green-50"
                }`}>
                  {currentTask.claimantVerification === "orb" ? "Orb-verified human" : currentTask.claimantVerification === "device" ? "Device-verified" : "Wallet-level"}
                </span>
              )}
              {currentTask.verificationResult.confidence !== undefined && (
                <span className="text-xs text-gray-400 ml-auto">{Math.round(currentTask.verificationResult.confidence * 100)}% confidence</span>
              )}
            </div>
            <p className="text-xs text-gray-400 leading-relaxed break-words">{String(currentTask.verificationResult.reasoning)}</p>
            {currentTask.verificationResult.verdict === "pass" && (
              <div className="mt-2 pt-2 border-t border-green-200">
                <p className="text-xs text-green-600 font-semibold">
                  {isRealMoney(currentTask) ? `$${currentTask.bountyUsdc} USDC released` : rewardAmountLabel(currentTask)}
                </p>
              </div>
            )}
            {currentTask.attestationTxHash && (
              <div className="mt-2 pt-2 border-t border-gray-200">
                <a
                  href={`https://worldscan.org/tx/${currentTask.attestationTxHash}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1.5 text-xs text-gray-900 underline underline-offset-2 min-h-[44px]"
                >
                  <svg className="shrink-0" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="2" y="7" width="20" height="14" rx="2" ry="2" /><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16" />
                  </svg>
                  On-chain attestation →
                </a>
              </div>
            )}
          </div>
        )}

        {/* Payment auto-releases via server - no manual release needed */}

        {/* Uniswap swap — DISABLED. The router address is Ethereum mainnet's,
            which on World Chain is a 2,109-byte contract with no
            exactInputSingle; it was also never allowlisted in the Developer
            Portal, so World blocked it as invalid_contract. Every tap produced
            a failed transaction. See SWAP_ENABLED in src/lib/contracts.ts. */}
        {SWAP_ENABLED && currentTask.status === "completed" && isClaimant && isMiniKit() && (
          <div className="bg-white border border-gray-200 rounded-2xl p-4">
            <div className="flex items-center gap-2 mb-3">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#f472b6" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="17 1 21 5 17 9" /><path d="M3 11V9a4 4 0 0 1 4-4h14" />
                <polyline points="7 23 3 19 7 15" /><path d="M21 13v2a4 4 0 0 1-4 4H3" />
              </svg>
              <span className="text-xs font-semibold text-gray-900">Swap Earnings</span>
              <span className="text-xs text-gray-500 ml-auto">via Uniswap V3</span>
            </div>
            <div className="flex gap-2 mb-3">
              {(["USDC", "WETH", "WLD"] as SwapToken[]).map((token) => (
                <button
                  key={token}
                  onClick={() => setSwapToken(token)}
                  className={`flex-1 min-h-[44px] py-2 rounded-xl text-xs font-medium transition-all ${
                    swapToken === token
                      ? "bg-black text-white"
                      : "bg-gray-50 text-gray-400 border border-gray-200 hover:bg-gray-100"
                  }`}
                >
                  {token}
                </button>
              ))}
            </div>
            {swapToken !== "USDC" ? (
              <button
                onClick={async () => {
                  if (!userId?.startsWith("0x")) return;
                  setSwapping(true);
                  const txPayload = encodeUniswapSwap(currentTask.bountyUsdc, swapToken, userId as `0x${string}`);
                  if (txPayload) {
                    try {
                      const swapResult = await MiniKit.sendTransaction(txPayload);
                      const swapHash = extractTxHash(swapResult);
                      if (swapHash) setTxSuccess(swapHash);
                      else alert("Swap transaction failed. Please try again.");
                    } catch (err) {
                      alert(err instanceof Error ? err.message : "Swap transaction rejected by wallet.");
                    }
                  }
                  setSwapping(false);
                }}
                disabled={swapping}
                className="w-full min-h-[44px] bg-pink-600 hover:bg-pink-500 text-white py-2.5 rounded-xl text-sm font-semibold active:scale-[0.98] transition-all disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {swapping ? (
                  <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <>Swap ${currentTask.bountyUsdc} USDC → {swapToken}</>
                )}
              </button>
            ) : (
              <p className="text-xs text-gray-400 text-center py-1">Select a token to swap your USDC earnings</p>
            )}
          </div>
        )}

        {/* Action buttons */}
        {currentTask.rewardType !== "usdc-v2" && currentTask.status === "open" && userId && !isPoster && (
          <button
            onClick={onSubmitProof}
            className="w-full bg-gray-900 hover:bg-gray-900 text-white font-semibold rounded-xl px-4 py-3 min-h-[44px] transition-colors active:scale-[0.98]"
          >
            {currentTask.escrowTxHash ? `Do it — earn $${currentTask.bountyUsdc} USDC` : "Do it"}
          </button>
        )}
        {currentTask.rewardType !== "usdc-v2" && currentTask.status === "claimed" && isClaimant && !isFlagged && !hasFollowUp && (
          <button
            onClick={onSubmitProof}
            className="w-full bg-gray-900 hover:bg-gray-900 text-white font-medium rounded-xl px-4 py-3 min-h-[44px] transition-colors active:scale-[0.98]"
          >
            Submit Proof
          </button>
        )}

        {/* AI Follow-up: claimant can respond and request re-evaluation */}
        {hasFollowUp && isClaimant && (!currentTask.companyCampaignId || currentTask.rewardType === "usdc-v2") && (
          <div className="bg-gray-50 border border-gray-200 rounded-2xl p-4">
            <div className="flex items-center gap-2 mb-2">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#a855f6" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" /><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" /><line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
              <span className="text-sm font-semibold text-gray-500">More info needed</span>
            </div>
            <p className="text-xs text-gray-400 mb-3">Reply to the question in the thread below, then tap re-evaluate.</p>
            <button
              onClick={async () => {
                setReEvaluating(true);
                setFollowUpError(null);
                try {
                  const send = () => fetch(`/api/tasks/${currentTask.id}/followup`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({}),
                  });
                  const res = await retryAfterReauth(await send(), send, onReauth);
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok) setFollowUpError(data.error || "Re-evaluation could not start. Try again.");
                  else { if (data.task) setCurrentTask(data.task); fetchMessages(); }
                } catch { setFollowUpError("Re-evaluation could not start. Try again."); }
                finally { setReEvaluating(false); }
              }}
              disabled={reEvaluating}
              className="w-full min-h-[44px] bg-gray-900 hover:bg-gray-900 text-white py-2.5 rounded-xl text-sm font-semibold active:scale-[0.98] transition-all disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {reEvaluating ? (
                <>
                  <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  Re-evaluating...
                </>
              ) : (
                <>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
                  </svg>
                  Re-evaluate Proof
                </>
              )}
            </button>
            {followUpError && <p role="alert" className="mt-2 text-sm text-red-700">{followUpError}</p>}
          </div>
        )}

        {isFlagged && currentTask.companyCampaignId && currentTask.rewardType !== "usdc-v2" && <a href="/history" className="block min-h-11 text-sm underline">Company proofs follow the campaign review rule. See History.</a>}
        {isFlagged && isPoster && (!currentTask.companyCampaignId || currentTask.rewardType === "usdc-v2") && (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-yellow-600 text-center">This proof was flagged. Your call — or request mediation.</p>
            <div className="flex gap-2">
              <button
                onClick={async () => {
                  const res = await fetch(`/api/tasks/${currentTask.id}/confirm`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ approved: true, proofSubmissionId: currentTask.proofSubmissionId ?? null }),
                  });
                  const data = await res.json();
                  if (data.task) setCurrentTask(data.task);
                  fetchMessages();
                }}
                className="flex-1 min-h-[44px] bg-green-600 hover:bg-green-500 text-white px-4 py-3 rounded-2xl text-sm font-semibold active:scale-[0.98] transition-all"
              >
                Approve
              </button>
              <button
                onClick={async () => {
                  const res = await fetch(`/api/tasks/${currentTask.id}/confirm`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ approved: false, proofSubmissionId: currentTask.proofSubmissionId ?? null }),
                  });
                  const data = await res.json();
                  if (data.task) setCurrentTask(data.task);
                  fetchMessages();
                }}
                className="flex-1 min-h-[44px] bg-red-600/80 hover:bg-red-600 text-white px-4 py-3 rounded-2xl text-sm font-semibold active:scale-[0.98] transition-all"
              >
                Reject
              </button>
            </div>
            <button
              onClick={async () => {
                setDisputing(true);
                const res = await fetch(`/api/tasks/${currentTask.id}/dispute`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ poster: userId }),
                });
                const data = await res.json();
                if (data.task) setCurrentTask(data.task);
                fetchMessages();
                setDisputing(false);
              }}
              disabled={disputing}
              className="w-full min-h-[44px] bg-gray-900 hover:bg-gray-900 text-white py-3 rounded-2xl text-sm font-semibold active:scale-[0.98] transition-all disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {disputing ? (
                <>
                  <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  Analyzing thread...
                </>
              ) : (
                <>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path d="M12 8h.01" />
                  </svg>
                  Mediate — Request verdict
                </>
              )}
            </button>
          </div>
        )}

        {/* Cancel task - poster can cancel open/claimed tasks.
            No window.confirm here: World App's webview suppresses native
            dialogs, which made this button a silent no-op (Oscar, 2026-07-31).
            Two-tap confirm instead, and failures are surfaced, never swallowed. */}
        {isPoster && (currentTask.status === "open" || currentTask.status === "claimed") && !(currentTask.rewardType === "usdc-v2" && (currentTask.escrowTxHash || fundTried || paymentBusy)) && (
          <div className="flex flex-col gap-2">
            <button
              onClick={async () => {
                if (!cancelArmed) { setCancelArmed(true); setCancelError(null); return; }
                setCancelBusy(true);
                setCancelError(null);
                try {
                  const res = await fetch(`/api/tasks/${currentTask.id}/cancel`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ poster: userId }),
                  });
                  const data = await res.json().catch(() => ({}));
                  if (res.ok && data.task) {
                    setCurrentTask(data.task);
                    setCancelArmed(false);
                  } else {
                    setCancelError(data.error || "Could not cancel this favour. Please try again.");
                  }
                } catch {
                  setCancelError("Network error — the favour was not cancelled. Please try again.");
                } finally {
                  setCancelBusy(false);
                }
              }}
              disabled={cancelBusy}
              className={`w-full min-h-[44px] border px-4 py-3 rounded-2xl text-sm font-medium active:scale-[0.98] transition-all disabled:opacity-50 ${
                cancelArmed ? "border-red-600 bg-red-600 text-white" : "border-red-200 text-red-600 hover:bg-red-50"
              }`}
            >
              {cancelBusy ? "Cancelling..." : cancelArmed ? "Tap again to confirm — this cannot be undone" : "Cancel favour"}
            </button>
            {cancelError && (
              <p className="text-xs text-red-600 text-center">{cancelError}</p>
            )}
          </div>
        )}

        {/* The thread (restored 14 Oct 2026; 75feeca dropped it on 28 Jun, so
            the doer could write and never read the answer). Names by role,
            never a wallet. Still readable after the favour is completed. */}
        {isParticipant && messages.length > 0 && (
          <section aria-label="Messages" className="flex flex-col gap-2">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-500">Messages</p>
            {messages.map((m) => {
              const mine = threadSpeaker(m.sender, { poster: currentTask.poster, claimant: currentTask.claimant, viewer: userId }) === "You";
              return (
                <div key={m.id} className={`max-w-[85%] rounded-2xl border px-3 py-2 ${mine ? "self-end bg-gray-900 border-gray-900 text-white" : "self-start bg-white border-gray-200 text-gray-900"}`}>
                  <p className={`text-[11px] font-semibold ${mine ? "text-gray-300" : "text-gray-500"}`}>{threadSpeaker(m.sender, { poster: currentTask.poster, claimant: currentTask.claimant, viewer: userId })}</p>
                  <p className="text-[14px] leading-snug whitespace-pre-wrap break-words">{m.text}</p>
                </div>
              );
            })}
          </section>
        )}
      </div>

      {/* Chat input - only show when there are messages */}
      {isParticipant && messages.length > 0 && currentTask.status !== "completed" && currentTask.status !== "failed" && (
        <div className="sticky bottom-14 bg-white border-t border-gray-200 px-4 py-3">
          <div className="flex gap-2">
            <input
              type="text"
              placeholder={hasFollowUp && isClaimant ? "Reply to AI's question..." : "Message..."}
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && sendMessage()}
              className={`flex-1 min-w-0 bg-gray-50 border rounded-xl px-4 py-2.5 text-sm min-h-[44px] focus:outline-none transition-colors placeholder:text-gray-400 ${
                hasFollowUp && isClaimant ? "border-gray-200 focus:border-gray-400" : "border-gray-200 focus:border-gray-400"
              }`}
            />
            <button
              onClick={sendMessage}
              disabled={!chatInput.trim() || sending}
              className="bg-black text-white px-4 min-w-[44px] min-h-[44px] rounded-xl text-sm font-medium disabled:opacity-30 active:scale-95 transition-all flex items-center justify-center"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="22" y1="2" x2="11" y2="13" />
                <polygon points="22 2 15 22 11 13 2 9 22 2" />
              </svg>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
