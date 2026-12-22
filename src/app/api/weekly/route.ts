import { NextRequest, NextResponse } from "next/server";
import { answerWeekly, weeklyView } from "@/lib/weekly-campaigns";
import { getClientIp, rateLimit } from "@/lib/rate-limit";

// The Monday campaign for a signed-out visitor. An unknown, unapproved, early or
// closed campaign all give the same answer, so this route never reveals that one
// is waiting. This week's running count is not returned: it is shown next Monday.
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(await weeklyView(Date.now()), { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: NextRequest) {
  // Phones on one mobile network can share an address, so this is wide.
  const limit = await rateLimit(`weekly:${getClientIp(req)}`, 60, 3_600_000, { oneStep: true });
  if (!limit.ok) return NextResponse.json({ error: "Too many answers from this network. Try again later." }, { status: 429 });

  const body = await req.json().catch(() => null);
  const outcome = await answerWeekly(body?.id, body?.answer, body?.cid, Date.now());
  switch (outcome.state) {
    case "not_open": return NextResponse.json({ error: "This campaign is not open." }, { status: 404 });
    case "invalid": return NextResponse.json({ error: "This answer could not be read." }, { status: 400 });
    case "unavailable": return NextResponse.json({ error: "Your answer was not saved. Try again." }, { status: 503 });
    default: return NextResponse.json({ counted: outcome.state === "counted", answer: outcome.answer });
  }
}
