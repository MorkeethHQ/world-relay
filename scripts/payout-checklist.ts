/**
 * What must be true before payouts open. DRAFT, 23 December 2026: never run on live data.
 *
 * READ ONLY. It asks the live app with plain page reads, the public chain through
 * the live app, and the store with reads only. It has no command that changes
 * anything, uses no wallet key and prints no setting value.
 *
 *   npx jiti scripts/payout-checklist.ts <commit that must be live> [old build address ...]
 */
import { SERVER_PAYOUTS_KEY } from "../src/lib/server-payouts";
import { unlockKeys } from "../src/lib/unlock-payout-safety";
import { CAMPAIGNS } from "../src/lib/campaigns";
import { describe, heldPayments, type Reader } from "./payout-list";
import { loadPayoutSettings } from "./payout-settings";

const SITE = "https://world-relay.vercel.app";
export type { Reader };
export type Look = (url: string, init: { method: "GET"; redirect: "manual"; cache: "no-store" }) => Promise<Pick<Response, "status" | "headers" | "json">>;

/** Printed before everything else, because no code can stop that button. */
export const FIRST = "FIRST: never use the rollback button on the Vercel site. No code can guard it, and the older version can pay while payouts are closed. To go back, use the undo of the release file. It runs prepare-undo first. If somebody pressed the button already, run that same undo at once. It puts the holds on.";

/** Nobody can check these from this computer. */
export const ONLY_OSCAR = [
  "Vercel settings: NEXT_PUBLIC_UMA_ORACLE_ADDRESS and NEXT_PUBLIC_DON_ADDRESS have no value.",
  "Vercel protection: every address of an older build asks for a login, not only the ones given here.",
  "Vercel Skew Protection: a page still on the old version must not reach the old build. Turn it off, or wait until it has run out.",
  "Close payouts for real: payout-ops close-all --apply, then read it back here. Then wait 5 minutes. A release that had begun can still finish. Its escrow contract pays it once.",
  "If the store is ever moved on purpose, the undo stops and an agent is needed. Until then: leave the lock live, run payout-ops close-all, and press nothing on the Vercel site.",
  "Read every waiting entry above by hand. An entry the hourly job skips is never sent, also not after opening. Decide each one.",
  "No oracle may be set while the bond code is as it is now. A second bond is possible once an earlier one is old. Have that closed before anyone sets an oracle.",
  "The old escrow must have nothing open. The daily job on this Mac at 08:10 returns expired favours from it and does not know the pause. If a favour is ever open there, stop that job first.",
  "Let one hourly run finish with payouts closed. Compare its waiting list and its list for a person with the public chain.",
  "Say yes to opening. Open one favour first: payout-ops open-one <entry> --apply. See one transfer, and see still one after two more hourly runs. Then run close-all, and only then think about open-helpers.",
];

export async function check(args: string[], db: Reader | null, look: Look, out: (s: string) => void): Promise<number> {
  out(FIRST);
  const [want, ...oldBuilds] = args;
  if (!/^[0-9a-f]{7,40}$/.test(want ?? "")) { out("Give the commit that must be live."); return 1; }
  let bad = 0;
  const read = (url: string) => look(url, { method: "GET", redirect: "manual", cache: "no-store" });
  const live = async (path: string) => {
    const reply = await read(SITE + path);
    return { status: reply.status, body: await reply.json().catch(() => null) as Record<string, unknown> | null };
  };
  /** A check that cannot be read counts as not passed. Only the kind of error is shown. */
  const item = async (name: string, test: () => Promise<[boolean, string]>) => {
    const [ok, detail] = await test().catch((err): [boolean, string] => [false, `could not be read (${err instanceof Error ? err.name : "error"})`]);
    if (!ok) bad++;
    out(`${ok ? "OK  " : "STOP"} ${name}: ${detail}`);
  };
  const value = (raw: unknown) => { try { return (typeof raw === "string" ? JSON.parse(raw) : raw) as { open?: unknown; only?: unknown } | null; } catch { return null; } };

  await item("Live build", async () => {
    const rev = String((await live("/api/health")).body?.revision ?? "");
    return [rev.slice(0, 7) === want.slice(0, 7), /^[0-9a-f]{7,40}$/.test(rev) ? rev.slice(0, 7) : "not reported"];
  });
  await item("Dispute bonds", async () => {
    // A page read. It never posts, because an older build would spend a bond.
    const on = (await live("/api/tasks/payout-checklist/escalate")).body?.umaEnabled;
    return [on === false, on === false ? "off on the live app" : on === true ? "ON, so the server can pay bonds" : "not reported"];
  });
  await item("Old escrow", async () => {
    const s = (await live("/api/escrow-stats")).body;
    const count = Number(s?.taskCount), locked = Number(s?.openLocked);
    return [count > 0 && s?.openLocked != null && locked === 0, s?.openLocked == null ? "not reported" : `${count} favours, ${locked} USDC still open`];
  });
  if (!oldBuilds.length) { bad++; out("STOP Old builds: no address given, so none was checked"); }
  for (const [i, url] of oldBuilds.entries()) {
    await item(`Old build ${i + 1}`, async () => {
      if (!/^https:\/\/[a-z0-9-]+\.vercel\.app\/?$/.test(url) || url.startsWith(SITE)) return [false, "this is not the address of one old build"];
      const reply = await read(url);
      const login = reply.status === 401 || (reply.status >= 300 && reply.status < 400 && /^https:\/\/vercel\.com\//.test(reply.headers.get("location") ?? ""));
      return [login, login ? "asks for a login" : `answers a visitor with ${reply.status}`];
    });
  }
  if (!db) { bad++; out("STOP Store: this computer has no store settings, so nothing in it was read"); }
  else {
    await item("Same store as the live app", async () => {
      const ids = (await db.smembers("task_ids")).map(String).filter((x) => /^[\w-]{8,}$/.test(x)).slice(0, 20);
      if (!ids.length) return [false, "the store here holds no favours"];
      let same = false; // a hidden favour answers 404 too, so ask for a few
      for (const id of ids) if (!same) same = (await live(`/api/tasks/${id}`)).status === 200;
      return [same, same ? "the live app knows a favour from the store here" : "the live app does not know a favour from the store here"];
    });
    await item("Payments to helpers", async () => {
      const now = value(await db.get(SERVER_PAYOUTS_KEY)), open = now?.open;
      if (typeof now?.only === "string") return [false, `OPEN FOR ONE: ${now.only}`];
      return [open === false, open === false ? "closed" : open === true ? "OPEN" : "no saved value, which also stops them. Run close-all so that it is written"];
    });
    for (const { id } of CAMPAIGNS.filter((c) => c.unlock)) await item(`Campaign ${id}`, async () => {
      const open = value(await db.get(unlockKeys.writerSwitch(id)))?.open === true;
      return [!open, open ? "OPEN" : "closed"];
    });
    // One reading for both lines, so they cannot disagree.
    const held = heldPayments(db);
    held.catch(() => {});
    await item("List for a person", async () => {
      const list = (await held).filter((h) => h.person);
      return [!list.length, list.length ? [`${list.length} to check first, see payout-ops`, ...list.map((h) => `       ${describe(h)}`)].join("\n") : "empty"];
    });
    await item("Waiting payments", async () => {
      const list = (await held).filter((h) => h.sends);
      return [true, [`up to ${list.length} go out after opening`, ...list.map((h) => `       ${describe(h)}`)].join("\n")];
    });
  }
  out(bad ? `${bad} not passed. Do not open payouts.` : "Everything this script can see passed. The list below still decides.");
  out("Only Oscar can do these:");
  ONLY_OSCAR.forEach((line, i) => out(`  ${i + 1}. ${line}`));
  return bad ? 1 : 0;
}

async function main() {
  loadPayoutSettings();
  const { Redis } = await import("@upstash/redis");
  const [url, token] = [process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN];
  const store = url && token ? new Redis({ url, token }) : null;
  // Four reads and nothing else can reach the store from here.
  const reader: Reader | null = store && { get: (k) => store.get(k), hgetall: (k) => store.hgetall(k), smembers: (k) => store.smembers(k), scan: (c, o) => store.scan(c, o) };
  process.exitCode = await check(process.argv.slice(2), reader, fetch as Look, console.log);
}

if (process.argv[1]?.endsWith("payout-checklist.ts")) {
  main().catch((err) => { console.error(`Stopped: ${err instanceof Error ? err.name : "error"}.`); process.exitCode = 1; });
}
