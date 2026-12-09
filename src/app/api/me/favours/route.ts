import { NextRequest, NextResponse } from "next/server";
import { getAuthedAddress } from "@/lib/session";
import { listTasks } from "@/lib/store";
import { myPostedFavours } from "@/lib/my-favours";

// GET /api/me/favours -> the signed-in person's own posted favours, newest first,
// each with its next step (fund, pay, reclaim, paid, refunded...). SESSION ONLY,
// never ?address=. FAVOUR18: without it a funder could not find their favour again.
export async function GET(req: NextRequest) {
  const address = getAuthedAddress(req, Date.now());
  const headers = { "Cache-Control": "private, no-store" };
  if (!address) return NextResponse.json({ authenticated: false, favours: [] }, { headers });
  return NextResponse.json({ authenticated: true, favours: myPostedFavours(await listTasks(), address) }, { headers });
}
