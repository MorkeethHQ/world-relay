import { coarse, publicIdOrSame } from "@/lib/public-id";
import { NextRequest, NextResponse } from "next/server";
import { createTask, listTasks, getTask } from "@/lib/store";
import { generateLocationBriefing } from "@/lib/ai-chat";
import { addMessage } from "@/lib/messages";
import { SHARED } from "@/lib/claim-epoch";
import { postTaskCreated } from "@/lib/xmtp";
import { broadcastEvent } from "@/lib/sse";
import { createEscrowTaskWithKey, isEscrowTaskFunded } from "@/lib/escrow";
import { getRedis } from "@/lib/redis";
import { checkAgentAuth } from "@/lib/api-keys";
import { getAuthedAddress } from "@/lib/session";
import { toApiTask, isHiddenTask, isRetiredBetOffer } from "@/lib/task-serializer";
import { rateLimit, getClientIp } from "@/lib/rate-limit";
import { sanitizeInput } from "@/lib/sanitize";
import { CUSTODY_RETIRED } from "@/lib/custody";

function getAgentWalletKey(agentId: string): string | null {
  const envKey = `AGENT_WALLET_${agentId.toUpperCase().replace(/-/g, "_")}`;
  return process.env[envKey] || null;
}

// A browser call from the app proves itself with the signed session cookie
// (lib/session.ts, HMAC over the wallet and expiry). Origin and Referer are not
// proof: any script outside a browser can set both to the site's own host, so a
// host match let a caller with no key and no session read this list at the
// signed-in tier (FAVOURSEC28, 28 Nov 2026).
function hasAppSession(req: NextRequest): boolean {
  return getAuthedAddress(req, Date.now()) !== null;
}

export async function GET(req: NextRequest) {
  const auth = await checkAgentAuth(req);
  if (!hasAppSession(req) && !auth.authenticated) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const statusFilter = url.searchParams.get("status") || "open";
  const agentId = url.searchParams.get("agent_id") || null;
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);
  const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);

  // R16: operator-hidden tasks are not offered to agents either.
  const allTasks = (await listTasks()).filter((t) => !isHiddenTask(t) && !isRetiredBetOffer(t));

  // Filter by status
  let filtered = allTasks;
  if (statusFilter !== "all") {
    filtered = filtered.filter((t) => t.status === statusFilter);
  }

  // Filter by agent_id (poster matches agent_<id> or agent:<id>)
  if (agentId) {
    filtered = filtered.filter(
      (t) => t.poster === `agent_${agentId}` || t.poster === `agent:${agentId}`
    );
  }

  const total = filtered.length;
  const paged = filtered.slice(offset, offset + limit);

  return NextResponse.json({
    tasks: paged.map((t) => {
      const base: Record<string, unknown> = {
        id: t.id,
        description: t.description,
        location: t.location,
        // An agent reads the board, not where a person stands: about 1 km (lib/public-id.ts).
        lat: coarse(t.lat, 2),
        lng: coarse(t.lng, 2),
        bountyUsdc: t.bountyUsdc,
        deadline: t.deadline,
        status: t.status,
        createdAt: t.createdAt,
      };

      // Include extra fields for completed/failed tasks
      if (t.status === "completed" || t.status === "failed") {
        // A public id, never the wallet: this list answers any key holder and any in-app request.
        base.claimant = publicIdOrSame(t.claimant);
        const visible = toApiTask(t);
        base.proofImageUrl = visible.proofImageUrl;
        base.attestationTxHash = visible.attestationTxHash;
        if (visible.verificationResult) {
          base.verificationResult = {
            verdict: visible.verificationResult.verdict,
            confidence: visible.verificationResult.confidence,
          };
        }
      }

      return base;
    }),
    pagination: {
      total,
      limit,
      offset,
      hasMore: offset + limit < total,
    },
  });
}

export async function POST(req: NextRequest) {
  // Custody retired, checked FIRST — before auth, rate limit and body parsing.
  // All three funding methods are ENTER paths into the escrow: (A) binds a
  // caller-supplied on-chain deposit, (B) `fund: true` calls
  // createEscrowTaskWithKey, which approves and deposits real USDC from a
  // server-held key, and (C) posts an unfunded money favour advertising a
  // "humans fund it via World App" flow whose UI no longer exists.
  // Refused before any escrow read or write, and before auth so the answer does
  // not depend on who is asking. Points tasks (no funding fields) post normally.
  // See src/lib/custody.ts.
  if (CUSTODY_RETIRED) {
    const peek = await req.clone().json().catch(() => ({}));
    if (peek?.fund || peek?.escrow_tx_hash || peek?.on_chain_id != null) {
      return NextResponse.json({
        error: "Custody retired",
        detail: "FAVOUR no longer escrows bounties. Post a points favour: omit fund, escrow_tx_hash and on_chain_id.",
      }, { status: 410 });
    }
  }

  const auth = await checkAgentAuth(req);
  if (!auth.authenticated) {
    return NextResponse.json({ error: "Unauthorized", hint: "Pass your API key as: Authorization: Bearer <key>" }, { status: 401 });
  }

  // Rate limit: 30 tasks per hour per IP
  const ip = getClientIp(req);
  const { ok } = await rateLimit(`agent-create:${ip}`, 30, 3_600_000);
  if (!ok) {
    return NextResponse.json({ error: "Rate limit exceeded. Max 30 tasks per hour." }, { status: 429 });
  }

  const body = await req.json();
  const { agent_id, lat, lng, bounty_usdc, deadline_hours, callback_url, recurring_hours, recurring_count } = body;

  // Sanitize text inputs
  const description = sanitizeInput(body.description || "", 500);
  const location = sanitizeInput(body.location || "", 200);

  // Funding method (pick one or none):
  // A) "escrow_tx_hash" + "on_chain_id" — agent funded it themselves on-chain
  // B) "fund": true — use agent's registered wallet (env var)
  // C) Neither — task posted unfunded, humans can fund via World App
  const { fund, escrow_tx_hash, on_chain_id } = body;


  if (!description || !location || !bounty_usdc) {
    return NextResponse.json({
      error: "Missing required fields",
      required: ["description", "location", "bounty_usdc"],
      optional: ["agent_id", "lat", "lng", "deadline_hours", "callback_url"],
      reward: "bounty_usdc posts as POINTS today (custody retired) — USDC deposits are closed; fund, escrow_tx_hash and on_chain_id return 410",
    }, { status: 400 });
  }

  if (callback_url) {
    try {
      const cbUrl = new URL(callback_url);
      if (cbUrl.protocol !== "https:") {
        return NextResponse.json({ error: "callback_url must use HTTPS" }, { status: 400 });
      }
    } catch {
      return NextResponse.json({ error: "Invalid callback_url" }, { status: 400 });
    }
  }

  const agentId = agent_id || null;
  const poster = agentId ? `agent_${agentId}` : `agent_${crypto.randomUUID().slice(0, 8)}`;

  // Determine funding
  let onChainId: number | null = null;
  let escrowTxHash: string | null = null;
  let fundingMethod: "self" | "wallet" | "human" = "human";

  // Path A: Agent claims it funded on-chain — VERIFY on-chain (Inv 3); never
  // trust the caller's on_chain_id. Without this an agent could reference ANY
  // funded escrow (incl. a victim's) and settle against the live amount (H1).
  if (escrow_tx_hash && on_chain_id != null) {
    const candidateId = Number(on_chain_id);
    const funded = await isEscrowTaskFunded(candidateId, Number(bounty_usdc)).catch(() => false);
    if (!funded) {
      return NextResponse.json({
        error: "escrow not verified on-chain for the given on_chain_id + bounty",
        hint: "Fund the escrow on World Chain (chainId 480) first, or omit on_chain_id for human funding",
      }, { status: 400 });
    }
    onChainId = candidateId;
    escrowTxHash = escrow_tx_hash;
    fundingMethod = "self";
  }
  // Path B: Fund from registered agent wallet
  else if (fund) {
    const walletKey = getAgentWalletKey(agentId || "default");
    if (!walletKey) {
      return NextResponse.json({
        error: `No wallet registered for agent "${agentId}"`,
        hint: `Set AGENT_WALLET_${(agentId || "DEFAULT").toUpperCase().replace(/-/g, "_")} on the server, OR fund the task yourself and pass escrow_tx_hash`,
        alternatives: {
          points: "Omit fund: the favour posts as points (custody retired; there is no USDC deposit path)",
        },
      }, { status: 400 });
    }

    const escrowResult = await createEscrowTaskWithKey(
      walletKey,
      description,
      Number(bounty_usdc),
      Number(deadline_hours) || 24,
    );

    if (!escrowResult) {
      return NextResponse.json({
        error: "Agent wallet funding failed — likely insufficient USDC",
        hint: "Send USDC to the agent wallet on World Chain (chainId 480)",
      }, { status: 400 });
    }

    onChainId = escrowResult.onChainId;
    escrowTxHash = escrowResult.txHash;
    fundingMethod = "wallet";
  }
  // Path C: No funding — human will fund later

  const task = await createTask({
    poster,
    description,
    location,
    lat: lat ? Number(lat) : null,
    lng: lng ? Number(lng) : null,
    bountyUsdc: Number(bounty_usdc),
    deadlineHours: Number(deadline_hours) || 24,
    agentId,
    recurring: recurring_hours ? { intervalHours: Number(recurring_hours), totalRuns: Number(recurring_count) || 7 } : null,
    callbackUrl: callback_url || null,
    onChainId,
    escrowTxHash,
  });

  if (escrowTxHash) {
    const redis = getRedis();
    if (redis) {
      await redis.set(`task:${task.id}`, JSON.stringify(task));
    }
  }

  // Post task creation to XMTP thread
  postTaskCreated(task).catch(console.error);

  // Fire-and-forget AI scout briefing (with agent personality if available)
  generateLocationBriefing(task, agentId || undefined).then(briefing => {
    if (briefing) addMessage(task.id, "relay-bot", briefing, SHARED);
  }).catch(console.error);

  await broadcastEvent("task:created", {
    taskId: task.id,
    description: task.description.slice(0, 60),
    location: task.location,
    bountyUsdc: task.bountyUsdc,
    status: task.status,
    agentName: task.agent?.name,
    timestamp: task.createdAt,
  });

  return NextResponse.json({
    task: {
      id: task.id,
      poster: task.poster,
      description: task.description,
      location: task.location,
      bountyUsdc: task.bountyUsdc,
      deadline: task.deadline,
      status: task.status,
      rewardType: task.rewardType,
      onChainId: task.onChainId,
      escrowTxHash: task.escrowTxHash,
    },
    funding: {
      method: fundingMethod,
      funded: !!escrowTxHash,
      escrowTxHash,
      onChainId,
      // Custody retired: path C is the only path that still creates a task, and
      // the number lands as POINTS (store.ts defaults rewardType). The old copy
      // promised a "fund it via World App" flow whose UI no longer exists.
      ...(fundingMethod === "human" ? {
        message: `Posted as a ${task.bountyUsdc}-point favour. USDC deposits are closed (custody retired); no money moves.`,
        task_url: `https://world-relay.vercel.app/task/${task.id}`,
      } : {
        message: `Task funded with $${bounty_usdc} USDC on-chain`,
      }),
    },
    // No contract address here, on purpose. A response that says "no money
    // moves" must not hand a bot an address to send USDC to; the old field
    // carried the RETIRED v1 proxy (guard: api-responses-no-retired-address).
    ...(callback_url ? { callback_url_registered: true } : {}),
  }, { status: 201 });
}
