// The release file of the payment lock, with a throwaway repo and stand-ins for
// vercel, curl and the operator script. Nothing real is reached.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const SOURCE = readFileSync(resolve(__dirname, "../../scripts/release-payout-lock.sh"), "utf8");
let T: string, repo: string, old: string, lock: string, settings: string[];
const STORE = 'KV_REST_API_URL="https://store.example.test"\n', MARK = createHash("sha256").update("https://store.example.test").digest("hex");
const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const file = (name: string, text?: string) => { if (text !== undefined) writeFileSync(join(T, name), text); return existsSync(join(T, name)) ? readFileSync(join(T, name), "utf8") : null; };
const bin = (name: string, body: string) => { writeFileSync(join(T, "bin", name), `#!/bin/bash\nT='${T}'\necho "${name} $*" >>"$T/calls"\n${body}\n`); chmodSync(join(T, "bin", name), 0o755); };
const go = (args: string[], typed = "") => {
  file("calls", "");
  const r = spawnSync("bash", [join(repo, "scripts/release-payout-lock.sh"), ...args], { input: typed, encoding: "utf8", env: { NODE_ENV: "test", HOME: T, PATH: `${T}/bin:/usr/bin:/bin`, LOCK_SETTINGS: join(T, "settings"), KV_REST_API_URL: "https://left-over.example.test" } });
  return { code: r.status, out: r.stdout + r.stderr, calls: (file("calls") ?? "").split("\n").filter(Boolean) };
};
const main = () => execFileSync("git", ["rev-parse", "main"], { cwd: join(T, "origin.git"), encoding: "utf8" }).trim();
const undoFiles = () => ["ops/Tonight/Undo/Undo FAVOUR release.command", "ops/Undo FAVOUR release.command"].map((f) => existsSync(join(T, f)));
const yes = (v = "Yes, live with payouts closed") => file("verdicts", JSON.stringify({ id: "dec23-favour-payout-lock", verdict: v }) + "\n");
const changes = (calls: string[]) => calls.filter((c) => /rollback|--apply/.test(c));

beforeEach(() => {
  T = realpathSync(mkdtempSync(join(tmpdir(), "lock-release-"))); repo = join(T, "repo");
  for (const d of ["bin", "ops/Tonight/Undo", "repo/scripts", "repo/node_modules/.bin"]) mkdirSync(join(T, d), { recursive: true });
  const at = (from: RegExp, to: string) => { expect(script).toMatch(from); script = script.replace(from, to); };
  let script = SOURCE;
  at(/^SITE=.*$/m, "SITE=https://site.example.test");
  settings = [`export PATH='${T}/bin:/usr/bin:/bin'`, `FAVOUR_SETTINGS='${T}/store'`, "SCOPE=team_fixture", `VERDICTS='${T}/verdicts'`, `STATE='${T}/state'`,
    `OLD_UNDO=('${T}/ops/Tonight/Undo/Undo FAVOUR release.command' '${T}/ops/Undo FAVOUR release.command')`, `OLD_RELEASE='${T}/ops/release.sh'`, `GUARDED_RELEASE='${T}/guarded'`];
  file("settings", settings.join("\n")); file("store", STORE); file("ops/release.sh", "earlier"); file("guarded", "the payment lock went out");
  at(/^PAUSE=5$/m, "PAUSE=0");
  at(/"\$WANT" 120 /, '"$WANT" 3 ');
  expect(script).not.toContain("world-relay.vercel.app");
  git("init", "-q", "-b", "main"); execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(T, "origin.git")]);
  git("remote", "add", "origin", join(T, "origin.git"));
  writeFileSync(join(repo, ".gitignore"), "node_modules\n"); git("add", "."); git("commit", "-q", "-m", "live"); git("push", "-q", "origin", "main"); old = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "scripts/release-payout-lock.sh"), script); git("add", "."); git("commit", "-q", "-m", "lock"); lock = git("rev-parse", "HEAD");
  for (const f of ["ops/Tonight/Undo/Undo FAVOUR release.command", "ops/Undo FAVOUR release.command"]) file(f, "tonight's undo");
  file("live", old); file("ops-closed", "closed"); yes();
  // The site follows the public repo, unless a rollback pinned it.
  bin("curl", `[[ "$*" == */api/health ]] || exit 0\nif [[ -f $T/pinned ]]; then r=$(cat $T/pinned); elif [[ -f $T/stuck ]]; then r=${old}; else r=$(git --git-dir=$T/origin.git rev-parse main); fi\necho "{\\"revision\\":\\"$r\\"}"`);
  bin("vercel", `case "$1" in inspect) if [[ "$2" == dpl_* ]]; then echo "id $2"; elif [[ -f $T/two ]]; then echo "id dpl_a dpl_b"; else echo "id dpl_live"; fi; echo "status Ready";; rollback) [[ -f $T/no-rollback ]] || echo ${old} >$T/pinned;; esac`);
  writeFileSync(join(repo, "node_modules/.bin/jiti"), `#!/bin/bash\nT='${T}'\necho "ops $*" >>"$T/calls"\n[[ -z "$KV_REST_API_URL" ]] || exit 9\nif [[ "$1" == *payout-checklist.ts ]]; then [[ -f $T/other-store ]] && echo "STOP Same store as the live app: no" || echo "OK   Same store as the live app: yes"; exit 1; fi\ncase "$2" in "") echo "Payments to helpers: $(cat $T/ops-closed)";; prepare-undo) read -r a; [[ "$a" == "PREPARE UNDO" ]] || exit 1; exit $(cat $T/busy 2>/dev/null || echo 0);; esac\n`);
  chmodSync(join(repo, "node_modules/.bin/jiti"), 0o755);
});
afterEach(() => rmSync(T, { recursive: true, force: true }));

it("--check, a missing yes and a wrong typed line change nothing", () => {
  const same = () => [main() === old, undoFiles(), existsSync(join(T, "state"))];
  const check = go([lock, "--check"]);
  expect([check.code, check.out.includes("CHECK PASS"), check.out.includes("dpl_live"), changes(check.calls), same()]).toEqual([0, true, true, [], [true, [true, true], false]]);
  expect([go([lock], "publish\n").code, same()]).toEqual([1, [true, [true, true], false]]);
  yes("Not yet, keep it here");
  expect([go([lock], "publish lock\n").code, same()]).toEqual([1, [true, [true, true], false]]);
});
it("stops at each guard before anything changes", () => {
  const cases: Array<[string, string, () => void, () => void]> = [
    ["another commit", "another version", () => {}, () => {}],
    ["unreviewed changes", "nobody reviewed", () => writeFileSync(join(repo, ".gitignore"), "node_modules\nx\n"), () => git("checkout", "-q", ".")],
    ["payouts open", "do not read as closed", () => file("ops-closed", "OPEN"), () => file("ops-closed", "closed")],
    ["open for one", "do not read as closed", () => file("ops-closed", "OPEN FOR ONE: escrow:8"), () => file("ops-closed", "closed")],
    ["another store on this computer", "not shown to be the live one", () => file("other-store", ""), () => rmSync(join(T, "other-store"))],
    ["no store address", "name no store", () => file("store", "X=1\n"), () => file("store", STORE)],
    ["no guarded copy", "guarded copy", () => file("guarded", "x"), () => file("guarded", "the payment lock went out")],
    ["no private file", "private start file", () => rmSync(join(T, "settings")), () => file("settings", settings.join("\n"))],
    ["a private value is missing", "have no SCOPE", () => file("settings", settings.filter((x) => !x.startsWith("SCOPE")).join("\n")), () => file("settings", settings.join("\n"))],
    ["no single deployment", "no exact way back", () => file("two", ""), () => rmSync(join(T, "two"))],
    ["another live version", "not the one in the public repo", () => file("pinned", "f".repeat(40)), () => rmSync(join(T, "pinned"))],
  ];
  for (const [name, why, breakIt, mend] of cases) {
    breakIt();
    const r = go([name === "another commit" ? old : lock], "publish lock\n");
    expect([name, r.code, r.out.includes(why), main() === old, undoFiles()]).toEqual([name, 1, true, true, [true, true]]);
    mend();
  }
});
it("holds no team name and no folder of this computer", () => {
  expect(SOURCE).not.toMatch(/team_|\$HOME|\/Users\/|\.local\/|dpl_[A-Za-z0-9]{10}/);
});
it("stops when the live code has a commit the lock does not have", () => {
  git("checkout", "-q", "-b", "dated", old); git("commit", "-q", "--allow-empty", "-m", "date the page"); git("push", "-q", "origin", "dated:main"); git("checkout", "-q", "main");
  const r = go([lock], "publish lock\n");
  expect([r.code, r.out.includes("on top and test it again"), undoFiles()]).toEqual([1, true, [true, true]]);
});
it("releases, saves the exact way back first, and puts tonight's undo away", () => {
  const r = go([lock], "publish lock\n");
  expect([r.code, main() === lock, undoFiles(), file("state/before")]).toEqual([0, true, [false, false], `${old} dpl_live ${lock} ${MARK}\n`]);
  expect([file("ops/release.sh"), file("state/retired-undo/release")]).toEqual(["the payment lock went out", "earlier"]);
  expect([changes(r.calls), file("state/retired-undo/1"), file("state/retired-undo/2")]).toEqual([[], "tonight's undo", "tonight's undo"]);
});
it("a refused push leaves everything as it was", () => {
  writeFileSync(join(T, "origin.git/hooks/pre-receive"), "#!/bin/bash\nexit 1\n"); chmodSync(join(T, "origin.git/hooks/pre-receive"), 0o755);
  const r = go([lock], "publish lock\n");
  expect([r.code, r.out.includes("Nothing was published"), main() === old, undoFiles(), file("state/before"), file("ops/release.sh")]).toEqual([1, true, true, [true, true], null, "earlier"]);
});
it("a build that never goes live still leaves the exact way back", () => {
  file("stuck", "");
  const r = go([lock], "publish lock\n");
  expect([r.code, r.out.includes("not live after 10 minutes"), file("state/before")]).toEqual([1, true, `${old} dpl_live ${lock} ${MARK}\n`]);
}, 60_000);
it("undo runs prepare-undo first, then names the exact deployment", () => {
  expect(go(["--undo"], "PREPARE UNDO\n").out).toContain("no record of a release");
  go([lock], "publish lock\n");
  const r = go(["--undo"], "PREPARE UNDO\n");
  expect([r.code, changes(r.calls)]).toEqual([0, [`ops scripts/payout-ops.ts prepare-undo ${old} dpl_live --apply`, "vercel rollback dpl_live --scope team_fixture --yes"]]);
});
it("undo rolls nothing back when prepare-undo stops, or when another version is live", () => {
  go([lock], "publish lock\n");
  file("busy", "1");
  expect([go(["--undo"], "PREPARE UNDO\n"), go(["--undo"], "no\n")].map((r) => [r.code, r.calls.some((c) => c.includes("rollback")), /nothing was rolled back/i.test(r.out)])).toEqual([[1, false, true], [1, false, true]]);
  file("busy", "0"); file("pinned", "f".repeat(40));
  const other = go(["--undo"], "PREPARE UNDO\n");
  expect([other.code, changes(other.calls)]).toEqual([1, []]);
});
it("undo works when the live page is down or names no version, and prepare-undo still comes first", () => {
  for (const page of ["exit 22", "echo '{\"revision\":null}'"]) {
    go([lock], "publish lock\n");
    bin("curl", `if [[ -f $T/pinned ]]; then echo "{\\"revision\\":\\"$(cat $T/pinned)\\"}"; else ${page}; fi`);
    const r = go(["--undo"], "PREPARE UNDO\n");
    expect([page, r.code, changes(r.calls)]).toEqual([page, 0, [`ops scripts/payout-ops.ts prepare-undo ${old} dpl_live --apply`, "vercel rollback dpl_live --scope team_fixture --yes"]]);
    rmSync(join(T, "pinned"));
  }
});
it("undo with the page down stops when the public repo holds another version, or does not answer", () => {
  go([lock], "publish lock\n");
  bin("curl", "exit 22");
  git("commit", "-q", "--allow-empty", "-m", "later"); git("push", "-q", "origin", "main");
  for (const why of ["this file cannot go back", "neither the live app nor the public repo"]) {
    const r = go(["--undo"], "PREPARE UNDO\n");
    expect([r.out.includes(why), r.code, changes(r.calls)]).toEqual([true, 1, []]);
    rmSync(join(T, "origin.git"), { recursive: true, force: true });
  }
});
it("undo stops when this computer names another store than at the release", () => {
  go([lock], "publish lock\n");
  file("store", 'KV_REST_API_URL="https://copy.example.test"\n');
  const r = go(["--undo"], "PREPARE UNDO\n");
  expect([r.code, r.out.includes("another store"), changes(r.calls)]).toEqual([1, true, []]);
  file("store", "KV_REST_API_URL=https://store.example.test\n"); // the same address, written without quotes
  expect(go(["--undo"], "PREPARE UNDO\n").code).toBe(0);
});
it("somebody pressed the Vercel button: the undo sees the older version, puts the holds on, and brings back the one it knows", () => {
  const older = old; // one version further back than the way back of this release
  git("checkout", "-q", "-b", "newer", old); git("commit", "-q", "--allow-empty", "-m", "tonight"); git("push", "-q", "origin", "newer:main"); old = git("rev-parse", "HEAD");
  git("checkout", "-q", "main"); git("rebase", "-q", "newer"); lock = git("rev-parse", "HEAD");
  bin("vercel", `case "$1" in inspect) [[ "$2" == dpl_* ]] && echo "id $2 Ready" || echo "id dpl_live Ready";; rollback) echo ${old} >$T/pinned;; esac`);
  expect(go([lock], "publish lock\n").code).toBe(0);
  const hold = `ops scripts/payout-ops.ts prepare-undo ${old} dpl_live --apply`, back = "vercel rollback dpl_live --scope team_fixture --yes";
  file("pinned", old);
  let r = go(["--undo"], "PREPARE UNDO\n");
  expect([r.code, changes(r.calls), r.out.includes("HELD:")]).toEqual([0, [hold], true]);
  file("busy", "1"); r = go(["--undo"], "PREPARE UNDO\n");
  expect([r.code, r.out.includes("can pay old favours"), r.out.includes("pays no helper"), r.out.includes("HELD:")]).toEqual([1, true, false, false]);
  file("busy", "0"); file("pinned", older); r = go(["--undo"], "PREPARE UNDO\n");
  expect([r.code, changes(r.calls), r.out.includes("BACK:")]).toEqual([0, [hold, back], true]);
  bin("vercel", "exit 1"); file("pinned", older); r = go(["--undo"], "PREPARE UNDO\n"); // Vercel refuses: the holds are on all the same
  expect([r.code, changes(r.calls), r.out.includes("the holds are on")]).toEqual([1, [hold, back], true]);
  file("pinned", "f".repeat(40)); r = go(["--undo"], "PREPARE UNDO\n");
  expect([r.code, changes(r.calls), r.out.includes("ask an agent at once")]).toEqual([1, [], true]);
});
it("a second line with a store address gives no mark, so nothing goes out and nothing goes back", () => {
  for (const line of ["export KV_REST_API_URL=https://b.example.test", "  KV_REST_API_URL=https://b.example.test", "KV_REST_API_URL = https://b.example.test"]) {
    file("store", `${STORE}${line}\n`);
    expect([line, go([lock], "publish lock\n").code, main() === old]).toEqual([line, 1, true]);
  }
});
