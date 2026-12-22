import { createHash } from "node:crypto";
import { getRedis } from "./redis";

// ONE CAMPAIGN EVERY MONDAY (Oscar, 22 Dec 2026, card returns22-favour-weekly).
// A real project to try, then one question. The first answer is one tap with no
// sign-in. Four weeks, then keep it only if more people return.
//
// SERVER ONLY. A client component may import types from this file, never values:
// the list would ship campaigns nobody has approved to every browser. The guard is
// in src/__tests__/weekly-campaigns.test.ts.
//
// A campaign is hidden unless both are true:
//   1. weekly:approved:<id> holds the digest of the exact text shown here. No
//      record, another digest or a failed read all mean hidden, so an edit after
//      approval hides the campaign again.
//   2. Its Monday has started in Paris. It closes at the next Monday.
//
// Answers are one hash per campaign, device id to answer id. The device id is the
// random one PageTracker already sends. No wallet or user agent is stored. The route's
// rate limit keeps a count per network address for one hour, as other routes do.

export type WeeklyAnswer = { id: string; label: string };
export type WeeklyCampaign = {
  id: string;
  monday: string; // YYYY-MM-DD, a Monday in Paris
  project: string;
  title: string;
  action: string;
  link: string;
  // A real picture of the project, from public/. sha256 is the start of the file's
  // own hash, so another picture under the same name also needs a new approval.
  picture?: { src: string; alt: string; sha256: string };
  question: string;
  answers: WeeklyAnswer[];
  // What Oscar does with the result. Never sent to a visitor.
  use: string;
};
export type PublicWeekly = Omit<WeeklyCampaign, "use" | "monday" | "picture"> & { picture: { src: string; alt: string } | null };
export type WeeklyResult =
  | { state: "unavailable" }
  | { state: "empty" }
  | { state: "counted"; total: number; answers: { label: string; count: number }[] };
export type WeeklyView = {
  current: PublicWeekly | null;
  last: { project: string; question: string; result: WeeklyResult } | null;
};

const FAILED: WeeklyAnswer = { id: "failed", label: "It did not work for me" };

export const WEEKLY_CAMPAIGNS: WeeklyCampaign[] = [
  {
    id: "2026-12-28-wave-radio",
    monday: "2026-12-28",
    project: "Wave Radio",
    title: "Did the podcast call it right?",
    action: "Open the scorecard. Pick one prediction and see what really happened.",
    link: "https://waveradio-five.vercel.app/#/calls",
    picture: { src: "/weekly/2026-12-28-wave-radio.jpg", alt: "The Wave Radio scorecard. Bars count predictions that were right, wrong and unresolved.", sha256: "db2412f0ff217df4" },
    question: "What should the scorecard show first?",
    answers: [
      { id: "right", label: "Predictions that came true" },
      { id: "wrong", label: "Predictions that were wrong" },
      { id: "open", label: "Predictions still open" },
      FAILED,
    ],
    use: "The group with the most taps moves to the top of the scorecard. Today the list is sorted by how bold the take was.",
  },
  {
    id: "2027-01-04-skillwire",
    monday: "2027-01-04",
    project: "SkillWire",
    title: "Pick a skill for an AI agent.",
    action: "Open this week's list. Find one skill you would try.",
    link: "https://skillwire.net/hot",
    question: "What would make you try a skill?",
    answers: [
      { id: "used", label: "Many real projects use it" },
      { id: "tested", label: "A test shows it helps" },
      { id: "example", label: "I can see an example first" },
      FAILED,
    ],
    use: "The answer with the most taps becomes the first thing shown on each row. The ranking is changing in December, so read the page again before approving this one.",
  },
  {
    id: "2027-01-11-tokens",
    monday: "2027-01-11",
    project: "Where did the tokens go",
    title: "See where an AI budget goes.",
    action: "Open the demo. Find the project that used the most. Every number in it is invented.",
    link: "https://morkeeth.github.io/token-inventory/",
    question: "What would you want to see first?",
    answers: [
      { id: "project", label: "Use by project" },
      { id: "day", label: "Use by day" },
      { id: "model", label: "Use by AI model" },
      FAILED,
    ],
    use: "The answer with the most taps becomes the first screen. Today it opens on projects, and days and models are folded away.",
  },
  {
    id: "2027-01-18-taste-city",
    monday: "2027-01-18",
    project: "Taste City",
    title: "Can three artists plan your evening?",
    action: "Open the sample. Tap Find what I'll love, then find places. The places are invented.",
    link: "https://taste-city.vercel.app/?demo=1&setup=1",
    question: "What should it ask you first?",
    answers: [
      { id: "artists", label: "Which artists I love" },
      { id: "where", label: "Where I am" },
      { id: "plan", label: "What I want to do" },
      FAILED,
    ],
    use: "The answer with the most taps becomes the first question on the page. Today it asks for an address first.",
  },
];

const approvedKey = (id: string) => `weekly:approved:${id}`;
const answersKey = (id: string) => `weekly:answers:${id}`;
const ANSWERS_TTL_SECONDS = 90 * 86400; // the same life as reach:<day>
const DEVICE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The calendar date in Paris at this instant, whatever zone the server runs in.
export function parisDay(now: number): string {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type: string) => p.find((x) => x.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}
function inWeek(c: WeeklyCampaign, now: number, weeksAfter: 0 | 1): boolean {
  const today = parisDay(now);
  return today >= addDays(c.monday, 7 * weeksAfter) && today < addDays(c.monday, 7 * (weeksAfter + 1));
}

// The "v1:" prefix also keeps the REST client from reading an all-digit digest as a number.
export function weeklyDigest(c: WeeklyCampaign): string {
  const shown = [c.id, c.monday, c.project, c.title, c.action, c.link, c.question, c.answers.map((a) => [a.id, a.label]), c.picture ? [c.picture.src, c.picture.alt, c.picture.sha256] : null];
  return `v1:${createHash("sha256").update(JSON.stringify(shown)).digest("hex").slice(0, 16)}`;
}

export async function isApproved(c: WeeklyCampaign): Promise<boolean> {
  try {
    const redis = getRedis();
    return !!redis && (await redis.get(approvedKey(c.id))) === weeklyDigest(c);
  } catch {
    return false;
  }
}

// Called only by the admin route, which checks the secret. The caller names the
// digest it reviewed, so text that changed since the review cannot be approved.
export async function setApproval(id: string, digest: string | null): Promise<"ok" | "unknown" | "changed" | "unavailable"> {
  const c = WEEKLY_CAMPAIGNS.find((x) => x.id === id);
  if (!c) return "unknown";
  if (digest !== null && digest !== weeklyDigest(c)) return "changed";
  const redis = getRedis();
  if (!redis) return "unavailable";
  try {
    if (digest === null) await redis.del(approvedKey(id));
    else await redis.set(approvedKey(id), digest);
    return "ok";
  } catch {
    return "unavailable";
  }
}

export async function readResult(c: WeeklyCampaign): Promise<WeeklyResult> {
  const redis = getRedis();
  if (!redis) return { state: "unavailable" };
  try {
    const given = Object.values((await redis.hgetall<Record<string, string>>(answersKey(c.id))) ?? {});
    const answers = c.answers.map((a) => ({ label: a.label, count: given.filter((g) => g === a.id).length })).sort((a, b) => b.count - a.count);
    const total = answers.reduce((n, a) => n + a.count, 0);
    return total === 0 ? { state: "empty" } : { state: "counted", total, answers };
  } catch {
    return { state: "unavailable" };
  }
}

export async function weeklyView(now: number): Promise<WeeklyView> {
  const shown = async (weeksAfter: 0 | 1) => {
    const c = WEEKLY_CAMPAIGNS.find((x) => inWeek(x, now, weeksAfter));
    return c && (await isApproved(c)) ? c : null;
  };
  const [current, last] = await Promise.all([shown(0), shown(1)]);
  return {
    current: current && {
      id: current.id, project: current.project, title: current.title, action: current.action,
      link: current.link, picture: current.picture ? { src: current.picture.src, alt: current.picture.alt } : null, question: current.question, answers: current.answers,
    },
    last: last && { project: last.project, question: last.question, result: await readResult(last) },
  };
}

export type AnswerOutcome =
  | { state: "counted" | "already"; answer: string }
  | { state: "not_open" | "invalid" | "unavailable" };

// HSETNX is the whole count: the first answer from a device is kept, and every
// later one, or two at once, changes nothing. The answer and its 90 days are saved
// in one transaction, so neither can exist without the other. A device that has
// answered is turned away before it, so a repeat tap does not restart the 90 days.
export async function answerWeekly(id: unknown, answer: unknown, device: unknown, now: number): Promise<AnswerOutcome> {
  const c = WEEKLY_CAMPAIGNS.find((x) => x.id === id);
  if (!c || !inWeek(c, now, 0) || !(await isApproved(c))) return { state: "not_open" };
  const field = typeof device === "string" ? device.toLowerCase() : "";
  const picked = c.answers.find((a) => a.id === answer);
  if (!picked || !DEVICE_RE.test(field)) return { state: "invalid" };
  const redis = getRedis();
  if (!redis) return { state: "unavailable" };
  const key = answersKey(c.id);
  try {
    const kept = await redis.hget<string>(key, field);
    if (kept) return { state: "already", answer: kept };
    const [first] = await redis.multi().hsetnx(key, field, picked.id).expire(key, ANSWERS_TTL_SECONDS).exec<[number, number]>();
    if (!first) return { state: "already", answer: (await redis.hget<string>(key, field)) ?? picked.id };
    return { state: "counted", answer: picked.id };
  } catch {
    return { state: "unavailable" };
  }
}
