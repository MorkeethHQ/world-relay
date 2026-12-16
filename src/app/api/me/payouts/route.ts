import { NextRequest, NextResponse } from "next/server";
import { getAuthedAddress } from "@/lib/session";
import { listMyPayouts } from "@/lib/campaign-unlock";

// GET /api/me/payouts -> the signed-in helper's own $2 campaign payouts:
// paid, waiting in the queue, or on hold. SESSION ONLY, never ?address=.
// Read only: it answers the same while payouts are paused.
export async function GET(req: NextRequest) {
  const address = getAuthedAddress(req, Date.now());
  const headers = { "Cache-Control": "private, no-store" };
  if (!address) return NextResponse.json({ authenticated: false, payouts: [] }, { headers });
  try {
    const payouts = await listMyPayouts(address);
    return NextResponse.json({ authenticated: true, payouts }, { headers });
  } catch {
    return NextResponse.json({ error: "payouts_unavailable" }, { status: 503, headers });
  }
}
