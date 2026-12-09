import { NextRequest, NextResponse } from "next/server";
import { getAuthedAddress } from "@/lib/session";
import { listContributions, type Contribution } from "@/lib/completions";
import { getTask } from "@/lib/store";

// FAVOUR18: a paid favour carries no points. Add its recorded payout (or that
// it is still pending) from the task row, for the helper's own favours only.
async function withPayout(c: Contribution, me: string): Promise<Contribution> {
  const task = await getTask(c.taskId).catch(() => null);
  if (!task || task.rewardType !== "usdc-v2" || task.claimant?.toLowerCase() !== me.toLowerCase()) return c;
  if (task.escrowV2RefundTx) return { ...c, paidFavour: true, paidUsdc: null, paidState: "refunded" };
  const paid = !!task.settlementTx && typeof task.escrowV2PaidUsdc === "number";
  return { ...c, paidFavour: true, paidUsdc: paid ? task.escrowV2PaidUsdc! : null, paidState: paid ? "paid" : "pending" };
}

// GET /api/me/contributions -> the signed-in person's own completed favours,
// newest first: what they did, the points, and a link to their proof.
//
// SESSION ONLY, never ?address=. A multi-completion favour is wiped after each pass,
// so these proof notes and links are no longer public anywhere else. Serving them
// by wallet address would publish a person's proofs to anyone who knows their
// address. The caller gets their own record or an empty list, and nothing else.
export async function GET(req: NextRequest) {
  const address = getAuthedAddress(req, Date.now());
  if (!address) {
    return NextResponse.json(
      { authenticated: false, contributions: [] },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }
  const contributions = await Promise.all((await listContributions(address)).map((c) => withPayout(c, address)));
  return NextResponse.json(
    { authenticated: true, contributions },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
