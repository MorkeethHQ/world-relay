import { recordCompanyAppealVote } from "@/lib/company-appeal";
import { NextRequest, NextResponse } from "next/server";
import { listTasks, getTask, posterConfirm } from "@/lib/store";
import { decidedFrom } from "@/lib/claim-epoch";
import { recordLatePassHistory } from "@/lib/completions";
import { getCardAnswer } from "@/lib/jury";
import { issueAppealDeck, recordAppealVote, getJudgeStats, isQualifiedJudge } from "@/lib/jury-appeal";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { trackEvent } from "@/lib/track";
import { ownerRefusal, getAuthedAddress } from "@/lib/session";

const WALLET_RE = /^0x[0-9a-fA-F]{40}$/;

// THE APPEAL DECK — flagged proofs that need a human call.
//
// The graded Real-or-Not deck has a known answer and pays a point for getting
// it right. This deck has NO known answer: these are real proofs the AI could
// not clear, and the humans decide. Measured 2026-09-03: 44% of photo proofs
// were flagged, including ones the verifier itself described as "a genuine
// phone capture". See lib/jury-appeal.ts.
export async function GET(req: NextRequest) {
  const address = getAuthedAddress(req, Date.now());
  const judge = address && WALLET_RE.test(address) ? address : null;
  if (!judge) return NextResponse.json({ error: "Sign in to review flagged photos.", cards: [], yourCallCounts: false }, { status: 403 });
  const tasks = await listTasks();
  const pool = new URL(req.url).searchParams.get("company") === "1" ? tasks.filter(t => !!t.companyCampaignId) : tasks;
  const cards = await issueAppealDeck(pool, judge, () => crypto.randomUUID());
  const stats = judge ? await getJudgeStats(judge) : { judged: 0, correct: 0 };
  return NextResponse.json({
    cards,
    // Honest up front: an unqualified judge may still swipe, and is told their
    // call will not count rather than discovering it afterwards.
    yourCallCounts: judge ? isQualifiedJudge(stats) : false,
    yourRecord: stats,
  }, { headers: { "Cache-Control": "private, no-store" } });
}

// POST /api/jury/appeal { address, cardId, verdict: "real" | "not" }
export async function POST(req: NextRequest) {
  const ip = getClientIp(req);
  const { ok } = await rateLimit(`appeal:${ip}`, 60, 60_000);
  if (!ok) return NextResponse.json({ error: "Slow down" }, { status: 429 });

  const body = await req.json().catch(() => null);
  if (!body?.address || !WALLET_RE.test(body.address) || !body?.cardId || !["real", "not"].includes(body.verdict)) {
    return NextResponse.json({ error: "address (wallet), cardId and verdict (real|not) required" }, { status: 400 });
  }

  // A cleared appeal moves points to the CLAIMANT, so the caller must prove the
  // wallet is theirs before their vote counts toward a quorum (Inv 4).
  const refusal = ownerRefusal(req, body.address, Date.now());
  if (refusal) return NextResponse.json(refusal, { status: 403 });

  const answer = await getCardAnswer(body.cardId);
  if (!answer || !answer.appeal) return NextResponse.json({ error: "Card expired or was never issued" }, { status: 409 });
  if (answer.judge && answer.judge.toLowerCase() !== body.address.toLowerCase()) {
    return NextResponse.json({ error: "Not your card" }, { status: 409 });
  }

  if (answer.companyAppealId) {
    const result = await recordCompanyAppealVote(body.address, answer.companyAppealId, body.verdict === "real", body.reason);
    return NextResponse.json(result, { status: "error" in result ? 409 : 200 });
  }
  const task = await getTask(answer.proofTaskId);
  if (!task) return NextResponse.json({ error: "Proof no longer exists" }, { status: 409 });

  if (task.companyCampaignId) return NextResponse.json({ error: "Load a current company review card." }, { status: 409 });
  const result = await recordAppealVote(body.address, task, body.verdict === "real");
  if ("error" in result) return NextResponse.json(result, { status: 409 });
  // THE DECISION ALSO SETTLES THE FAVOUR (2026-10-05). A resolved appeal used to
  // move points and leave the favour "claimed" with its flag, so a favour many
  // people could answer stayed held by one decided proof. On 5 Oct 2026 the
  // public board held 10 plain photo favours that way. The quorum vote now
  // applies the same store transition the poster's own decision uses: accepted
  // counts the reply, takes the person's slot and reopens a multi-reply favour;
  // declined reopens it. posterConfirm refuses anything not still claimed and
  // flagged, so a late or repeated vote changes nothing, and isAppealable has
  // already refused every favour with money on it. No credit is written here:
  // the points were written once, inside recordAppealVote.
  if (result.counted && result.outcome !== "pending") {
    const settled = await posterConfirm(task.id, result.outcome === "cleared", decidedFrom(task)).catch(() => null);
    if (settled && result.outcome === "cleared") await recordLatePassHistory(task).catch(console.error);
  }
  trackEvent("jury_appeal_vote", { counted: result.counted, outcome: result.outcome }).catch(() => {});
  return NextResponse.json(result);
}
