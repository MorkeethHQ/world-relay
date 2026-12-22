import { NextRequest, NextResponse } from "next/server";
import { WEEKLY_CAMPAIGNS, isApproved, readResult, setApproval, weeklyDigest } from "@/lib/weekly-campaigns";

// Oscar's approval, one Monday campaign at a time.
// GET lists each campaign with its digest and whether it is approved,
// and its counts. Visitors see a result for one week only; this keeps it readable.
// POST {id, digest} approves exactly that text. POST {id, revoke: true} hides it.
export const dynamic = "force-dynamic";

function refused(req: NextRequest): NextResponse | null {
  const secret = req.headers.get("authorization")?.replace("Bearer ", "");
  if (secret && secret === process.env.ADMIN_SECRET) return null;
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

export async function GET(req: NextRequest) {
  const no = refused(req);
  if (no) return no;
  const campaigns = await Promise.all(WEEKLY_CAMPAIGNS.map(async (c) => ({ ...c, digest: weeklyDigest(c), approved: await isApproved(c), result: await readResult(c) })));
  return NextResponse.json({ campaigns });
}

export async function POST(req: NextRequest) {
  const no = refused(req);
  if (no) return no;
  const body = await req.json().catch(() => null);
  const revoke = body?.revoke === true;
  if (typeof body?.id !== "string" || (!revoke && typeof body?.digest !== "string")) {
    return NextResponse.json({ error: "id and digest required, or id and revoke: true" }, { status: 400 });
  }
  const done = await setApproval(body.id, revoke ? null : body.digest);
  if (done === "ok") return NextResponse.json({ id: body.id, approved: !revoke });
  const status = { unknown: 404, changed: 409, unavailable: 503 }[done];
  return NextResponse.json({ error: done }, { status });
}
