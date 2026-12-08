import { NextRequest, NextResponse } from "next/server";
import { getAuthedAddress } from "@/lib/session";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { getRedis } from "@/lib/redis";
import { DRAFT_PREFIX, getPublishedCampaign } from "@/lib/campaign-drafts";
import { getPayPlan, listPaySlots, takePaySlot } from "@/lib/pay-slots";
import { buildFundBatch, fundSummary, isPaySlot, publicSlots, slotCounts, slotState } from "@/lib/pay-plan";
import { ESCROW_V2_FUND_DISCLOSURE, ESCROW_V2_VERSION, EscrowV2Status, getEscrowV2Record, isLegacyEscrowVersion, escrowV2Address, escrowV2DeadlineFor, escrowV2Enabled, escrowV2MaxConcurrent, escrowV2TaskId } from "@/lib/escrow-v2";
import { FAVOUR_POTS_VERSION, favourIdFor, getFavourRecord } from "@/lib/favour-pots";
import { resolveFundingTarget } from "@/lib/escrow-funding-target";
import { reserveEscrowFundingTargets } from "@/lib/escrow-funding-intent";
import { listTasks } from "@/lib/store";
import { trackEvent } from "@/lib/track";

// PAID REVIEWS of one project (19 Oct 2026). Two things only live here:
//   GET            the plan, the slots and what the signed-in wallet may do.
//   POST take      a reviewer takes one slot (one per wallet, never the builder).
//   POST prepare-fund  the builder gets ONE transaction batch that funds every
//                  taken, unfunded slot, plus the summary shown before confirm.
// Everything after the builder signs goes through the EXISTING /api/escrow-v2
// route per slot (verify-funded, prepare-release, verify-released, prepare-refund,
// verify-refunded). No new contract, no new money path, FAVOUR holds nothing.

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const plan = await getPayPlan(id).catch(() => null);
  if (!plan) return NextResponse.json({ plan: null }, { headers: { "Cache-Control": "no-store" } });
  const owner = await ownerOf(id);
  const me = getAuthedAddress(req, Date.now());
  const slots = await listPaySlots(id).catch(() => [] as Awaited<ReturnType<typeof listPaySlots>>);
  const pub = publicSlots(slots, me, owner ?? "");
  const isOwner = !!me && !!owner && me.toLowerCase() === owner.toLowerCase();
  if (isOwner) {
    await Promise.all(pub.map(async (slot, index) => {
      if (slot.state !== "funded" && slot.state !== "reviewed") return;
      const task = slots[index];
      const address = task.escrowV2Address as `0x${string}` | null;
      if (!address) return;
      const record = task.escrowV2Version === FAVOUR_POTS_VERSION
        ? await getFavourRecord(favourIdFor(task.poster as `0x${string}`, task.id), address).catch(() => null)
        : isLegacyEscrowVersion(task.escrowV2Version) ? await getEscrowV2Record(task.id, address).catch(() => null) : null;
      if (!record || record.status !== EscrowV2Status.Funded) return;
      const deadline = Number(record.deadline) * 1000;
      slot.reclaimAfter = new Date(deadline).toISOString();
      slot.reclaimable = Date.now() > deadline;
    }));
  }
  const mine = me ? slots.find((t) => t.claimant?.toLowerCase() === me.toLowerCase()) : undefined;
  const unfunded = slots.filter((t) => slotState(t) === "taken" && !!t.claimant);
  return NextResponse.json(
    {
      plan,
      open: escrowV2Enabled(),
      counts: slotCounts(pub, plan),
      slots: pub,
      isOwner,
      mine: mine ? { taskId: mine.id, state: slotState(mine) } : null,
      fund: isOwner ? fundSummary(plan, unfunded, Date.now()) : null,
      disclosure: ESCROW_V2_FUND_DISCLOSURE,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const me = getAuthedAddress(req, Date.now());
  if (!me) return NextResponse.json({ error: "Sign in first.", code: "reauth_required" }, { status: 403 });
  if (!/^0x[0-9a-fA-F]{40}$/.test(me)) {
    return NextResponse.json({ error: "Open FAVOUR in World App for paid reviews.", code: "wallet_required" }, { status: 403 });
  }
  const limit = await rateLimit(`pay:${getClientIp(req)}`, 20, 60_000);
  if (!limit.ok) return NextResponse.json({ error: "Too many requests. Try again in a minute." }, { status: 429 });
  if (!escrowV2Enabled()) return NextResponse.json({ error: "Paid reviews are not open right now." }, { status: 404 });

  const body = ((await req.json().catch(() => null)) ?? {}) as { action?: unknown };
  const campaign = await getPublishedCampaign(id).catch(() => null);
  if (!campaign) return NextResponse.json({ error: "This project is not live yet." }, { status: 404 });
  const owner = await ownerOf(id);
  if (!owner) return NextResponse.json({ error: "This project has no builder on record." }, { status: 404 });

  switch (body.action) {
    case "take": {
      const r = await takePaySlot(id, owner, campaign.productName ?? campaign.company, campaign.brief, me);
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
      trackEvent("pay_slot_taken", { campaignId: id, taskId: r.task.id }).catch(() => {});
      return NextResponse.json({ taskId: r.task.id, state: slotState(r.task) }, { status: 201 });
    }
    case "prepare-fund": {
      if (me.toLowerCase() !== owner.toLowerCase()) return NextResponse.json({ error: "Only the builder can fund reviews." }, { status: 403 });
      const plan = await getPayPlan(id);
      if (!plan) return NextResponse.json({ error: "This project has no paid reviews." }, { status: 404 });
      const tasks = await listTasks({ strict: true }).catch(() => null);
      if (!tasks) return NextResponse.json({ error: "Could not check outstanding payments. Try again later." }, { status: 503 });
      const slots = tasks.filter((t) => isPaySlot(t, id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const unfunded = slots.filter((t) => slotState(t) === "taken" && t.claimant && /^0x[0-9a-fA-F]{40}$/.test(t.claimant));
      if (unfunded.length === 0) return NextResponse.json({ error: "No reviewer is waiting for funding." }, { status: 409 });
      const maxOutstanding = escrowV2MaxConcurrent();
      const address = escrowV2Address();
      const needsReview = () => NextResponse.json({ error: "A review slot already has funding or a different binding. Refresh before funding." }, { status: 409 });
      const unavailable = () => NextResponse.json({ error: "Could not confirm the funding targets. Try again later." }, { status: 503 });
      try {
        for (const slot of unfunded) {
          if (slot.poster.toLowerCase() !== owner.toLowerCase() || slot.bountyUsdc !== plan.perReviewUsd) return needsReview();
          const target = await resolveFundingTarget(slot, "prepare-fund");
          if ((target.escrowV2Version != null && target.escrowV2Version !== ESCROW_V2_VERSION) ||
              (target.escrowV2Address && target.escrowV2Address.toLowerCase() !== address.toLowerCase())) return needsReview();
          const record = await getEscrowV2Record(slot.id, address);
          if (!record) return unavailable();
          if (record.status !== EscrowV2Status.None) return needsReview();
        }
      } catch {
        return unavailable();
      }
      const nowMs = Date.now();
      const items = unfunded.map((t) => ({
        taskId: t.id,
        recipient: t.claimant as `0x${string}`,
        usd: plan.perReviewUsd,
        deadline: escrowV2DeadlineFor(t.deadline, nowMs),
      }));
      const payload = buildFundBatch(items, address);
      if (!payload) return NextResponse.json({ error: "Paid reviews are not open right now." }, { status: 404 });
      try {
        const reserved = await reserveEscrowFundingTargets(owner, items.map((item) => item.taskId),
          { address, version: ESCROW_V2_VERSION }, maxOutstanding, tasks);
        if (reserved === "conflict") return needsReview();
        if (reserved === "cap") return NextResponse.json({ error: "This batch would exceed the outstanding payment limit." }, { status: 429 });
      } catch {
        return unavailable();
      }
      trackEvent("pay_prepare_fund", { campaignId: id, count: items.length, usd: items.length * plan.perReviewUsd }).catch(() => {});
      return NextResponse.json({
        payload,
        contract: address,
        summary: fundSummary(plan, unfunded, nowMs),
        slots: items.map((i) => ({ taskId: i.taskId, taskIdHash: escrowV2TaskId(i.taskId), amount: i.usd, deadline: i.deadline.toString() })),
        disclosure: ESCROW_V2_FUND_DISCLOSURE,
      });
    }
    default:
      return NextResponse.json({ error: "unknown action" }, { status: 400 });
  }
}

/** The builder's wallet: the draft's owner. Read through the draft store, which
 *  the public campaign shape leaves out on purpose. */
async function ownerOf(id: string): Promise<string | null> {
  const redis = getRedis();
  if (!redis) return null;
  const raw = await redis.get(`${DRAFT_PREFIX}${id}`).catch(() => null);
  if (!raw) return null;
  try {
    const d = (typeof raw === "string" ? JSON.parse(raw) : raw) as { owner?: string };
    return typeof d.owner === "string" ? d.owner : null;
  } catch {
    return null;
  }
}
