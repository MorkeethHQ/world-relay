import { bookedPotsDepositStatus } from "@/lib/funded-pots";
import { campaignIntakePaused } from "@/lib/contribution-responses";
import { ownerRefusal, getAuthedAddress } from "@/lib/session";
import { isHiddenTask, toApiTask } from "@/lib/task-serializer";
import { NextRequest, NextResponse } from "next/server";
import { claimTask, getTask } from "@/lib/store";
import { boundEscrowOpen } from "@/lib/claim-epoch";
import { EscrowV2Status, getEscrowV2Record, usdToUnits } from "@/lib/escrow-v2";
import { postClaimNotification, postClaimBriefing, syncAndProcessMessages } from "@/lib/xmtp";
import { generateClaimBriefing } from "@/lib/ai-chat";
import { notifyTaskClaimed } from "@/lib/notifications";
import { addNotification } from "@/lib/notifications-store";
import { broadcastEvent } from "@/lib/sse";
import { recordFavourClaimed } from "@/lib/proof-of-favour";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { trackEvent } from "@/lib/track";
import { checkSeedCap } from "@/lib/seed-caps";
import { getUserVerificationLevel, tierGateError } from "@/lib/verification-tier";
import { isWelcomeSourceRow } from "@/lib/welcome-shape";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  const ip = getClientIp(req);
  const { ok } = await rateLimit(`claim:${ip}`, 20, 60_000);
  if (!ok) {
    return NextResponse.json({ error: "Too many requests. Try again in a minute." }, { status: 429 });
  }

  const body = await req.json();
  const { claimant, claimCode } = body;

  if (!claimant) {
    return NextResponse.json({ error: "Missing claimant" }, { status: 400 });
  }

  const task = await getTask(id);
  if (!task || isHiddenTask(task)) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  // Claiming names a wallet and awards claim points. Bind every claim to the
  // signed wallet, including ordinary points favours while SESSION_ENFORCE is off.
  const refusal = ownerRefusal(req, claimant, Date.now());
  if (refusal) return NextResponse.json(refusal, { status: 403 });

  if (task.companyCampaignId) {
    try { if (await campaignIntakePaused(task.companyCampaignId)) return NextResponse.json({ error: "The company is answering earlier work. New contributions are paused." }, { status: 409 }); }
    catch { return NextResponse.json({ error: "Campaign availability could not be checked. Please retry." }, { status: 503 }); }
  }
  if (task.taskType === "double-or-nothing" || task.donOnChainId != null) {
    return NextResponse.json({ error: "New betting claims are closed. Existing participants can still finish their favour." }, { status: 410 });
  }

  // WELCOME (2026-10-05). A shared Welcome row is not claimed any more: a claim
  // holds it for everyone, which is how all 8 were held on 5 Oct 2026. A person
  // does the step on their own instance, and nobody claims another's instance.
  if (task.welcomeFor) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }
  if (task.status === "open" && isWelcomeSourceRow(task)) {
    return NextResponse.json(
      { error: "Open this favour from the Welcome campaign to do it.", code: "welcome_instance_required" },
      { status: 409 },
    );
  }

  if (task.claimCode && task.claimCode !== claimCode) {
    return NextResponse.json({
      error: "Invalid claim code",
      requiresCode: true,
      message: "This is a restricted bounty. Enter the claim code to unlock it.",
    }, { status: 403 });
  }

  // Escrow-v2 tasks: accepting IS the money moment — the poster funds the
  // escrow bound to THIS claimant's address right after this accept. So the
  // claimant must be a real wallet address (it becomes the immutable on-chain
  // recipient) and dev accounts can never be recipients.
  if (task.rewardType === "usdc-v2") {
    if (claimant.startsWith("dev_")) {
      return NextResponse.json({
        error: "Dev accounts cannot claim USDC favours",
        message: "This favour pays real USDC. Verify with World ID to claim it.",
      }, { status: 403 });
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(claimant)) {
      return NextResponse.json({
        error: "Wallet address required",
        message: "USDC favours pay to your wallet — open FAVOUR in World App to claim.",
      }, { status: 400 });
    }
    // Same dollar-tier gate funded tasks get: the bounty is real money the
    // moment the poster funds, so gate at accept, not after.
    const gate = await tierGateError(claimant, task.bountyUsdc);
    if (gate) {
      return NextResponse.json({
        error: "Insufficient verification level",
        required: gate.required,
        current: gate.current,
        message: `This task requires ${gate.required} verification. Your level: ${gate.current}.`,
      }, { status: 403 });
    }
  }

  if (claimant.startsWith("dev_") && task.escrowTxHash) {
    return NextResponse.json({
      error: "Dev accounts cannot claim funded tasks",
      message: "This task has real USDC escrow. Verify with World ID to claim it.",
    }, { status: 403 });
  }

  const userLevel = claimant.startsWith("dev_")
    ? "wallet"
    : await getUserVerificationLevel(claimant);

  // Tier gate applies to funded (real-USDC) tasks only. A points bounty is not
  // dollars, so gating a "10 points" task as $10 wrongly blocked wallet-level users.
  const taskIsFunded = task.onChainId !== null || !!task.escrowTxHash;
  if (taskIsFunded) {
    const gate = await tierGateError(claimant, task.bountyUsdc);
    if (gate) {
      return NextResponse.json({
        error: "Insufficient verification level",
        required: gate.required,
        current: gate.current,
        message: `This task requires ${gate.required} verification. Your level: ${gate.current}.`,
      }, { status: 403 });
    }
  }

  // Daily per-wallet cap on official (seeded) tasks so one claimant can't
  // sweep a whole seeded batch.
  const seedCap = await checkSeedCap(task, claimant);
  if (!seedCap.allowed) {
    return NextResponse.json({ error: "Daily limit reached", message: seedCap.message }, { status: 403 });
  }

  // A funded v2/v3 escrow pays only the wallet bound when it was funded. An
  // older reopen could leave such a favour open; only that wallet may take it
  // (FAVOUR13 review, finding 3). The chain says who it is; a failed read refuses.
  if (task.escrowV2Version === 4) {
    const status = await bookedPotsDepositStatus(task);
    if (status !== "funded") {
      return NextResponse.json({ error: status === "closed" ? "This escrow is no longer funded." : "Payment could not be verified. Try again shortly." },
        { status: status === "closed" ? 409 : 503 });
    }
  }

  let boundPayee: string | null = null;
  if (boundEscrowOpen(task)) {
    const record = await getEscrowV2Record(id, task.escrowV2Address as `0x${string}`).catch(() => null);
    if (!record) {
      return NextResponse.json({ error: "Could not check this favour's payment. Try again shortly." }, { status: 503 });
    }
    if (record.status !== EscrowV2Status.Funded || record.funder.toLowerCase() !== task.poster.toLowerCase() ||
        record.amount !== usdToUnits(task.bountyUsdc)) {
      return NextResponse.json({ error: "This escrow is no longer funded." }, { status: 409 });
    }
    if (record.recipient.toLowerCase() !== claimant.toLowerCase()) {
      return NextResponse.json({
        error: "Payment locked to another helper",
        message: "This favour's payment is locked to the helper who first took it. It cannot pay anyone else.",
      }, { status: 409 });
    }
    boundPayee = record.recipient;
  }

  const updated = await claimTask(
    id,
    claimant,
    userLevel as "orb" | "device" | "wallet",
    { boundPayee, funding: task },
  );
  if (!updated) {
    return NextResponse.json({ error: "Cannot claim task" }, { status: 400 });
  }

  trackEvent("task_claimed", { taskId: id, claimant, bounty: updated.bountyUsdc, category: updated.category }).catch(() => {});
  trackEvent("loop_start", { taskId: id, submitter: claimant }).catch(() => {});
  await postClaimNotification(updated, claimant);
  notifyTaskClaimed(updated.poster, updated.description).catch(console.error);

  // In-app notification to poster
  addNotification({
    userId: updated.poster,
    type: "task_claimed",
    title: "Task claimed!",
    body: `Someone claimed "${updated.description.slice(0, 40)}..."`,
    taskId: updated.id,
  }).catch(console.error);

  // Award Proof of Favour points for claiming a task
  recordFavourClaimed(claimant).catch(console.error);

  generateClaimBriefing(updated, updated.agent?.id || undefined).then(async (briefing) => {
    if (briefing) await postClaimBriefing(updated.id, updated.claimId ?? null, briefing);
  }).catch(console.error);

  await broadcastEvent("task:claimed", {
    taskId: updated.id,
    description: updated.description.slice(0, 60),
    location: updated.location,
    bountyUsdc: updated.bountyUsdc,
    status: updated.status,
    agentName: updated.agent?.name,
    timestamp: new Date().toISOString(),
  });

  syncAndProcessMessages().catch(console.error);

  // The allow list, never the stored row: it holds the poster's callbackUrl
  // and claimCode (FAVOUR12 round 2, finding 5).
  return NextResponse.json({ task: toApiTask(updated, getAuthedAddress(req, Date.now())) });
}
