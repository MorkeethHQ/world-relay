/**
 * What must be true before payouts open. DRAFT, 23 December 2026: never run on live data.
 *
 * READ ONLY. It asks the live app with plain page reads, the public chain through
 * the live app, and the store with reads only. It has no command that changes
 * anything, uses no wallet key and prints no setting value.
 *
 *   npx tsx scripts/payout-checklist.ts <commit that must be live> [old build address ...]
 */
import { resolve } from "node:path";
import { SERVER_PAYOUTS_KEY, WAITING_KEY } from "../src/lib/server-payouts";
import { NEEDS_PERSON_SET } from "../src/lib/needs-person";
import { unlockKeys } from "../src/lib/unlock-payout-safety";
import { CAMPAIGNS } from "../src/lib/campaigns";

const SITE = "https://world-relay.vercel.app";
export type Reader = {
  get(k: string): Promise<unknown>;
  hgetall(k: string): Promise<Record<string, unknown> | null>;
  smembers(k: string): Promise<unknown[]>;
};
export type Look = (url: string, init: { method: "GET"; redirect: "manual"; cache: "no-store" }) => Promise<Pick<Response, "status" | "headers" | "json">>;

/** Nobody can check these from this computer. */
export const ONLY_OSCAR = [
  "Vercel settings: NEXT_PUBLIC_UMA_ORACLE_ADDRESS and NEXT_PUBLIC_DON_ADDRESS have no value.",
  "Vercel protection: every address of an older build asks for a login, not only the ones given here.",
  "Close payouts for real: payout-ops close-all --apply, then read it back here.",
  "Let one hourly run finish with payouts closed. Compare its waiting list and its list for a person with the public chain.",
  "Say yes to opening. Then open for one small payment, see one transfer, and see still one after two more hourly runs.",
];

export async function check(args: string[], db: Reader | null, look: Look, out: (s: string) => void): Promise<number> {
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
  const value = (raw: unknown) => { try { return (typeof raw === "string" ? JSON.parse(raw) : raw) as { open?: unknown } | null; } catch { return null; } };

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
      const ids = (await db.smembers("task_ids")).map(String).filter((x) => /^[\w-]{8,}$/.test(x)).slice(0, 5);
      if (!ids.length) return [false, "the store here holds no favours"];
      let same = false; // a hidden favour answers 404 too, so ask for a few
      for (const id of ids) same ||= (await live(`/api/tasks/${id}`)).status === 200;
      return [same, same ? "the live app knows a favour from the store here" : "the live app does not know a favour from the store here"];
    });
    await item("Payments to helpers", async () => {
      const open = value(await db.get(SERVER_PAYOUTS_KEY))?.open;
      return [open === false, open === false ? "closed" : open === true ? "OPEN" : "no saved value, which also stops them. Run close-all so that it is written"];
    });
    for (const { id } of CAMPAIGNS.filter((c) => c.unlock)) await item(`Campaign ${id}`, async () => {
      const open = value(await db.get(unlockKeys.writerSwitch(id)))?.open === true;
      return [!open, open ? "OPEN" : "closed"];
    });
    await item("List for a person", async () => {
      const n = (await db.smembers(NEEDS_PERSON_SET)).length;
      return [n === 0, n ? `${n} to check first, see payout-ops` : "empty"];
    });
    await item("Waiting payments", async () => [true, `${Object.keys((await db.hgetall(WAITING_KEY)) ?? {}).length} go out after opening`]);
  }
  out(bad ? `${bad} not passed. Do not open payouts.` : "Everything this script can see passed. The list below still decides.");
  out("Only Oscar can do these:");
  ONLY_OSCAR.forEach((line, i) => out(`  ${i + 1}. ${line}`));
  return bad ? 1 : 0;
}

async function main() {
  const { config } = await import("dotenv");
  config({ path: resolve(__dirname, "../.env.local"), quiet: true });
  const { Redis } = await import("@upstash/redis");
  const [url, token] = [process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN];
  const store = url && token ? new Redis({ url, token }) : null;
  // Three reads and nothing else can reach the store from here.
  const reader: Reader | null = store && { get: (k) => store.get(k), hgetall: (k) => store.hgetall(k), smembers: (k) => store.smembers(k) };
  process.exitCode = await check(process.argv.slice(2), reader, fetch as Look, console.log);
}

if (process.argv[1]?.endsWith("payout-checklist.ts")) {
  main().catch((err) => { console.error(`Stopped: ${err instanceof Error ? err.name : "error"}.`); process.exitCode = 1; });
}
