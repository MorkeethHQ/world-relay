import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";

// Mechanical guardrails for the SECURITY-INVARIANTS.md classes that ~20 broad
// reviews missed. These catch the easy-to-regress anti-patterns so a future
// change can't silently reintroduce them. They are intentionally conservative
// (exact anti-patterns, not heuristics) to avoid flaky failures.

const SRC = join(__dirname, "..");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__") continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const files = walk(SRC);
const read = (f: string) => readFileSync(f, "utf8");

describe("invariant guards", () => {
  it("Inv 6: escrow onChainId binding is uniqueness-guarded (one escrow funds one task)", () => {
    // C1 (Jul 12 audit): without an atomic uniqueness claim, task B could bind
    // task A's already-funded onChainId (isEscrowTaskFunded only proves it's
    // funded, not that it belongs here) and settle against the LIVE on-chain
    // amount — draining the victim's escrow. Both binding paths (createTask +
    // setOnChainId AND seedTask) must go through claimOnChainId before persisting.
    const store = files.find((f) => /lib\/store\.ts$/.test(f))!;
    const src = read(store);
    expect(src, "store must define an atomic onChainId claim (claimOnChainId)").toMatch(/claimOnChainId/);
    const guardedCalls = (src.match(/claimOnChainId\(/g) || []).length;
    // def + 3 call sites (createTask, setOnChainId, seedTask). seedTask persists
    // directly, so it must claim too or it reopens the drain via a bind-less funded task.
    expect(guardedCalls, "createTask + setOnChainId + seedTask must all enforce claimOnChainId (def + 3 call sites)").toBeGreaterThanOrEqual(4);
  });

  it("Inv 6: existing pre-fix escrows are backfilled (claimOnChainId only binds NEW tasks)", () => {
    // C1 writes a bind only at create/link time, so escrows funded BEFORE the fix
    // had no bind and stayed drainable. A one-time backfill must exist to bind them.
    const scriptsDir = join(__dirname, "..", "..", "scripts");
    const hasBackfill = readdirSync(scriptsDir).includes("backfill-escrow-binds.ts");
    expect(hasBackfill, "a backfill that binds pre-existing funded escrows must exist").toBe(true);
    expect(read(join(scriptsDir, "backfill-escrow-binds.ts"))).toMatch(/escrow:bind:/);
  });

  it("Inv 3: no placeholder escrow tx hash — funded means a real 0x+64hex hash", () => {
    // The seed route once shipped escrowTxHash: "funded", which passed every
    // truthiness-based funding guard with no on-chain backing.
    const offenders = files.filter((f) => /escrowTxHash:\s*["']funded["']/.test(read(f)));
    expect(offenders, `placeholder funded string in: ${offenders.join(", ")}`).toEqual([]);
  });

  it("Inv 5: verifyProofStub (random verdict) is never awarded in production unguarded", () => {
    // Any file that calls verifyProofStub must also reference a production guard
    // (NODE_ENV) so a random 70%-pass verdict can't earn in prod.
    const callers = files.filter((f) => {
      const s = read(f);
      return /verifyProofStub\s*\(/.test(s) && !/verify-proof\.ts$/.test(f);
    });
    for (const f of callers) {
      expect(read(f), `verifyProofStub used without a production guard in ${f}`).toMatch(/NODE_ENV/);
    }
  });

  it("Inv 4: spoofable poster/claimant routes enforce session ownership", () => {
    // confirm/cancel/dispute release or refund escrow off a public address; they
    // must check the session. Since 14 Oct 2026 that is the hard gate:
    // ownerRefusal, or the poster read from the session (getAuthedAddress) and
    // matched with addressMatches. ownershipError (the SESSION_ENFORCE gate) is
    // still accepted, as the weakest form.
    for (const route of ["confirm", "cancel", "dispute"]) {
      const f = files.find((p) => p.endsWith(join(route, "route.ts")));
      expect(f, `${route}/route.ts not found`).toBeTruthy();
      expect(read(f!), `${route} route must enforce session ownership`).toMatch(/(?:ownershipError|ownerRefusal)\(|getAuthedAddress\(req[\s\S]*addressMatches\(/);
    }
  });

  it("Inv 4: points-spending routes enforce session ownership (anti-grief)", () => {
    // stake/appeal debit or award points off a body-supplied address. Without a
    // session gate anyone could spend or farm points as another wallet. These two
    // accept the stronger unconditional ownerRefusal gate as well.
    for (const route of [
      join("jury", "appeal"),
    ]) {
      const f = files.find((p) => p.endsWith(join(route, "route.ts")));
      expect(f, `${route}/route.ts not found`).toBeTruthy();
      expect(read(f!), `${route} route must enforce ownership`).toMatch(/(?:ownershipError|ownerRefusal)\(/);
    }
  });

  it("Inv 4: the FRONT DOOR points writers gate UNCONDITIONALLY, not behind a flag", () => {
    // Changed 2026-09-20. The routes a new person actually walks through, the
    // board proof submission and REAL OR NOT, must not depend on SESSION_ENFORCE.
    // That switch shipped permissive and stayed permissive for months, so an
    // invariant gated by it could be disabled rather than violated and production
    // answered an anonymous points write with 409 from the store instead of 403
    // from the gate. ownerRefusal takes no flag, which is the whole point, so this
    // test also fails if someone swaps it back to ownershipError.
    for (const route of [join("verify-proof"), join("jury")]) {
      const f = files.find((p) => p.endsWith(join(route, "route.ts")));
      expect(f, `${route}/route.ts not found`).toBeTruthy();
      const src = read(f!);
      expect(src, `${route} route must call ownerRefusal`).toMatch(/ownerRefusal\(/);
      expect(src, `${route} route must not gate points writes behind SESSION_ENFORCE`).not.toMatch(/ownershipError\(/);
    }
    // And the helper itself must not consult the switch. A gate that reads the
    // flag one layer down is the same hole with more files.
    const sess = files.find((p) => p.endsWith(join("lib", "session.ts")));
    expect(sess, "session.ts not found").toBeTruthy();
    const src = read(sess!);
    const start = src.indexOf("export function ownerRefusal");
    expect(start, "ownerRefusal not found in session.ts").toBeGreaterThanOrEqual(0);
    const rest = src.slice(start + 1);
    const nextExport = rest.indexOf("\nexport ");
    const body = nextExport === -1 ? rest : rest.slice(0, nextExport);
    expect(body, "ownerRefusal must not consult sessionEnforced()").not.toMatch(/sessionEnforced\(/);
  });

  it("Inv 2: manual poster-confirm never releases funded escrow (money is AI-verified only)", () => {
    // The confirm route is manual (non-AI) and was the spoofable theft vector.
    // Funded escrow must move only through AI verification, so confirm must not
    // touch releaseEscrow.
    const f = files.find((p) => p.endsWith(join("confirm", "route.ts")));
    expect(f, "confirm/route.ts not found").toBeTruthy();
    expect(read(f!), "confirm route must not release escrow (funded settles via AI verification)").not.toMatch(/releaseEscrow/);
  });

  it("Inv 1: every points mutator serializes its read-modify-write under withWalletLock (no mint)", () => {
    // totalPoints is a JSON blob updated read-modify-write; without a per-wallet
    // lock two concurrent writers lose a deduction = a points MINT (proven: 10
    // concurrent spends of 10 on a 100-pt balance left 90, not 0). Each mutator
    // below must run inside withWalletLock. Mechanical check: the function body
    // (decl → next top-level `export `) must reference withWalletLock.
    const pof = files.find((p) => p.endsWith(join("lib", "proof-of-favour.ts")));
    expect(pof, "proof-of-favour.ts not found").toBeTruthy();
    const src = read(pof!);
    const mutators = [
      "spendPoints", "awardPoints", "recordFavourClaimed",
      "recordFavourAttempted", "recordFavourCompleted", "recordFavourFailed",
      "recordFavourPosted", "recordDailyActivity",
    ];
    for (const name of mutators) {
      const start = src.indexOf(`export async function ${name}`);
      expect(start, `${name} not found in proof-of-favour.ts`).toBeGreaterThanOrEqual(0);
      const rest = src.slice(start + 1);
      const nextExport = rest.indexOf("\nexport ");
      const body = nextExport === -1 ? rest : rest.slice(0, nextExport);
      expect(body, `${name} must wrap its read-modify-write in withWalletLock`).toMatch(/withWalletLock\(/);
    }
  });

  it("Inv 2: escrow release sites record settlement (no fire-and-forget)", () => {
    // Every route that calls releaseEscrow must also record the outcome via
    // markSettled/markSettlementPending, never discard it.
    const releasers = files.filter((f) => /releaseEscrow\s*\(/.test(read(f)) && /app\/api\//.test(f));
    for (const f of releasers) {
      const s = read(f);
      expect(s, `releaseEscrow in ${f} must record settlement`).toMatch(/markSettl(ed|ementPending)/);
    }
  });

  it("Inv 2: funder reward fires only on confirmed settlement, never at fund/post time (farm-proof)", () => {
    // recordFundingReward pays the funder points; it must ride the settlement
    // choke point (store.markSettled), NOT a create/fund/PATCH route — otherwise
    // a fund-then-cancel refund would farm points with no money ever moving.
    const callers = files.filter((f) => /recordFundingReward\s*\(/.test(read(f)));
    const offenders = callers.filter(
      (f) => !f.endsWith(join("lib", "store.ts")) && !f.endsWith(join("lib", "proof-of-favour.ts"))
    );
    expect(offenders, `recordFundingReward must only run from store.markSettled, not: ${offenders.join(", ")}`).toEqual([]);
    const store = files.find((p) => p.endsWith(join("lib", "store.ts")));
    const s = read(store!);
    const start = s.indexOf("export async function markSettled");
    expect(start, "markSettled not found").toBeGreaterThanOrEqual(0);
    const body = s.slice(start, s.indexOf("\nexport ", start + 1));
    expect(body, "markSettled must award the funder via recordFundingReward").toMatch(/recordFundingReward\(/);
  });

  it("Inv 2: funder reward is idempotent and funded-only (a task pays its funder at most once)", () => {
    // Two settlement paths (verify-proof pass + reconcile cron) and retries must
    // never double-pay; and points tasks / unfunded posts must never pay.
    const pof = read(files.find((p) => p.endsWith(join("lib", "proof-of-favour.ts")))!);
    const start = pof.indexOf("export async function recordFundingReward");
    expect(start, "recordFundingReward not found").toBeGreaterThanOrEqual(0);
    const body = pof.slice(start, pof.indexOf("\nexport ", start + 1));
    expect(body, "recordFundingReward must guard once-per-task with a redis set").toMatch(/sadd\(["']funding_rewarded["']/);
    expect(body, "recordFundingReward must skip points tasks and unfunded posts").toMatch(/rewardType === "points"/);
  });

  it("Inv 2: escrow release refuses a task claimed on-chain by a non-relayer (no payout hijack)", () => {
    // releasePayment pays the ON-CHAIN claimant. Anyone can call claimTask()
    // directly, so releaseEscrow must compare the claimant to the relayer and
    // bail if a third party (or a self-claiming runner) holds the claim — else it
    // pays them AND double-forwards to the recipient from the relayer's funds.
    const f = files.find((p) => p.endsWith(join("lib", "escrow.ts")));
    expect(f, "escrow.ts not found").toBeTruthy();
    const s = read(f!);
    const start = s.indexOf("export async function releaseEscrow");
    expect(start, "releaseEscrow not found").toBeGreaterThanOrEqual(0);
    const body = s.slice(start, s.indexOf("\nexport ", start + 1));
    expect(body, "releaseEscrow must compare the on-chain claimant against the relayer").toMatch(/relayer[\s\S]*claimant|claimant[\s\S]*relayer/);
  });

  it("Inv 8: campaign payouts sign only with their own wallet, never the escrow key", () => {
    // Oscar, 7 Dec 2026: YES, OWN WALLET. A payout that signs with the escrow
    // key can freeze behind an escrow send, and puts the proxy upgrade key on
    // every daily payout. getPayoutClients must read only the payout key and
    // refuse a payout key that is the escrow wallet.
    const f = files.find((p) => p.endsWith(join("lib", "escrow.ts")));
    expect(f, "escrow.ts not found").toBeTruthy();
    const s = read(f!);
    const start = s.indexOf("export function getPayoutClients");
    expect(start, "getPayoutClients not found").toBeGreaterThanOrEqual(0);
    const body = s.slice(start, s.indexOf("\n}", start) + 2);
    expect(body, "payouts must read FAVOUR_PAYOUT_WALLET_KEY").toMatch(/process\.env\.FAVOUR_PAYOUT_WALLET_KEY/);
    expect(body, "payouts must never read the escrow key").not.toMatch(/XMTP_WALLET_KEY|getSignerKey|RP_SIGNING_KEY/);
    expect(body, "payouts must refuse a payout key that is the escrow wallet").toMatch(/escrow[\s\S]*address[\s\S]*===[\s\S]*address/);
    // Saved bytes signed by another wallet are never broadcast (favour9 review).
    const u = files.find((p) => p.endsWith(join("lib", "campaign-unlock.ts")));
    expect(u, "campaign-unlock.ts not found").toBeTruthy();
    const cu = read(u!);
    const guard = cu.indexOf("rec.signed.sender !== clients.wallet.account.address.toLowerCase()) return null");
    expect(guard, "the broadcast must be refused for a record signed by another wallet").toBeGreaterThanOrEqual(0);
    expect(guard, "the signer check must come before the broadcast").toBeLessThan(cu.indexOf("sendRawTransaction"));
  });

  it("Inv 5: feedback-tasks route gates unverified point minting (ownership + daily earn cap)", () => {
    // The endpoint awards points off a public `address` with no proof; without a
    // gate it minted ~120 pts/day/wallet across templates. It must enforce session
    // ownership AND cap the earn to once per wallet per day.
    const f = files.find((p) => p.endsWith(join("feedback-tasks", "route.ts")));
    expect(f, "feedback-tasks/route.ts not found").toBeTruthy();
    const s = read(f!);
    // Hard gate since 14 Oct 2026 (ownerRefusal ignores SESSION_ENFORCE).
    expect(s, "feedback-tasks must call ownerRefusal").toMatch(/ownerRefusal\(/);
    expect(s, "feedback-tasks must cap the daily earn (once-per-day earn lock)").toMatch(/earned:/);
  });
});

it("retired predictions refuse both new records and new stakes without a store", async () => {
  const create = await import("@/app/api/predictions/route");
  const stake = await import("@/app/api/predictions/[id]/stake/route");
  expect((await create.POST()).status).toBe(410);
  expect((await stake.POST()).status).toBe(410);
});
