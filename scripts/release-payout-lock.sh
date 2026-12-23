#!/bin/bash
# DRAFT, 23 December 2026: never run on the live app. Oscar only.
# Puts the payment lock live with payouts closed. It brings its own way back.
#   release-payout-lock.sh <full commit> --check   guards only, changes nothing
#   release-payout-lock.sh <full commit>           guards, one typed line, release, checks
#   release-payout-lock.sh --undo                  prepare-undo first, then back to the exact deployment
# Never use the rollback button on the Vercel site. It skips prepare-undo, and no code can guard it.
set -euo pipefail
SITE=https://world-relay.vercel.app
CARD=dec23-favour-payout-lock; YES="Yes, live with payouts closed"
PAUSE=5
stop() { echo "STOP: $1"; exit 1; }
# The Vercel team and the folders of this computer are in a private file, not in this one.
[[ -f "${LOCK_SETTINGS:-}" ]] || stop "start this through the private start file. Nothing was changed."
source "$LOCK_SETTINGS"
for v in FAVOUR_SETTINGS SCOPE VERDICTS STATE OLD_UNDO OLD_RELEASE GUARDED_RELEASE; do [[ -n "${!v:-}" ]] || stop "the private settings have no $v. Nothing was changed."; done
export FAVOUR_SETTINGS
unset KV_REST_API_URL KV_REST_API_TOKEN # only the settings file names the store, never a leftover in this window
# A mark of the store address, never the address itself. Two lines with an address: nobody knows which one counts, so no mark.
store_mark() { local u; [[ "$(grep -cE '^[[:space:]]*(export[[:space:]]+)?KV_REST_API_URL[[:space:]]*[=:]' "$FAVOUR_SETTINGS" 2>/dev/null || true)" == 1 ]] || return 1; u="$(sed -n 's/^KV_REST_API_URL=//p' "$FAVOUR_SETTINGS" 2>/dev/null | tail -1 | tr -d "\r\"' ")"; [[ -n "$u" ]] && printf %s "$u" | shasum -a 256 | cut -d' ' -f1; }
json() { python3 -I -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
cd "$(dirname "$0")/.."
ops() { node_modules/.bin/jiti scripts/payout-ops.ts "$@"; }
health() { curl -fsS --max-time 25 "$SITE/api/health" | json 'd["revision"]'; }
main_now() { git ls-remote origin refs/heads/main | cut -f1; }
wait_for() { local n; for ((n = 0; n < $2; n++)); do [[ "$(health 2>/dev/null || true)" == "$1" ]] && return 0; sleep "$PAUSE"; done; return 1; }
answer() { python3 -I - "$VERDICTS" "$CARD" <<'P'
import json,sys
a=""
for l in open(sys.argv[1]):
    try: d=json.loads(l)
    except ValueError: continue
    if not isinstance(d,dict) or d.get("id")!=sys.argv[2]: continue
    if d.get("undo") is True: a=""; continue
    if d.get("verdict")!="NOTE": a=d.get("verdict") or ""
print(a)
P
}
# The deployment behind the public address now. Exactly one id, ready, or nothing.
deployment() {
  local text ids; text="$(vercel inspect "$1" --scope "$SCOPE" </dev/null 2>&1 || true)"
  ids="$(grep -oE 'dpl_[A-Za-z0-9]+' <<<"$text" | sort -u || true)"
  [[ "$text" == *Ready* && "$ids" =~ ^dpl_[A-Za-z0-9]+$ ]] && echo "$ids"
}
closed() { local now; now="$(ops)" || return 1; [[ $'\n'"$now"$'\n' == *$'\nPayments to helpers: closed\n'* ]]; }

if [[ "${1:-}" == --undo ]]; then
  [[ -f "$STATE/before" ]] || stop "there is no record of a release, so nobody knows what to go back to."
  read -r OLD OLD_DPL NEW STORE <"$STATE/before"
  [[ "$OLD" =~ ^[0-9a-f]{40}$ && "$OLD_DPL" =~ ^dpl_[A-Za-z0-9]+$ && "$NEW" =~ ^[0-9a-f]{40}$ && "$STORE" =~ ^[0-9a-f]{64}$ ]] || stop "the record of the release is damaged."
  # An undo is needed most when the live page is broken, so the public repo counts then.
  LIVE="$(health 2>/dev/null || true)"; [[ "$LIVE" =~ ^[0-9a-f]{40}$ ]] || LIVE="$(main_now || true)"
  [[ -n "$LIVE" ]] || stop "neither the live app nor the public repo answers, so the version is unknown."
  # Somebody can have pressed the rollback button on the Vercel site. Then an older version is live without the holds.
  if [[ "$LIVE" == "$NEW" ]]; then
    NOW="Nothing was rolled back. While the lock is live and payouts are closed, the app pays no helper, also when the page is down. Never use the rollback button on the Vercel site."
  elif git merge-base --is-ancestor "$LIVE" "$OLD" 2>/dev/null; then
    NOW="An older version, ${LIVE:0:7}, is live and can pay old favours. Ask an agent at once."
    echo "Version ${LIVE:0:7} from before the lock is live. Either somebody went back without this file, or the lock is not live yet. Now the holds go on."
  else
    stop "the live version ${LIVE:0:7} is newer than this file or unknown to it, so this file cannot go back. Press nothing on the Vercel site and ask an agent at once."
  fi
  [[ "$(store_mark || true)" == "$STORE" ]] || stop "this computer names another store than at the release, so the old favours could not be held there. The right settings file must be back first. If the store was moved on purpose, an agent is needed, because the older version would use the earlier store. $NOW"
  # If an older version is live, the holds come first, whatever else is wrong.
  if [[ "$LIVE" == "$NEW" ]]; then
    [[ "$(deployment "$OLD_DPL" || true)" == "$OLD_DPL" ]] || stop "the deployment to go back to is not available. $NOW"
    echo "Back to version ${OLD:0:7}, deployment $OLD_DPL. First payouts are closed and old favours are held."
  fi
  ops prepare-undo "$OLD" "$OLD_DPL" --apply || stop "prepare-undo did not finish, so the holds are not all on. $NOW If a payment is still running, run this again in 3 minutes."
  if [[ "$LIVE" == "$OLD" ]]; then
    echo "HELD: version ${OLD:0:7} is live, payouts are closed and old favours are held. Nothing to roll back. Ask an agent to put the lock back."
    exit 0
  fi
  vercel rollback "$OLD_DPL" --scope "$SCOPE" --yes || true
  wait_for "$OLD" 24 || stop "version ${OLD:0:7} is not confirmed as live. Payouts are closed and the holds are on. Press nothing on the Vercel site and ask an agent at once."
  echo "BACK: version ${OLD:0:7} is live. Payouts stay closed. The holds stay until the lock is live again and end-undo has run."
  echo "New pushes do not go live by themselves until an agent sets that right."
  exit 0
fi

WANT="${1:-}"; MODE="${2:-}"
[[ "$WANT" =~ ^[0-9a-f]{40}$ && ( -z "$MODE" || "$MODE" == --check ) ]] || stop "give the full reviewed commit, then --check or nothing. Or --undo alone."
echo "1. The code is the reviewed version"
[[ "$(git rev-parse HEAD)" == "$WANT" ]] || stop "this folder holds another version."
[[ -z "$(git status --porcelain --untracked-files=no)" ]] || stop "this folder has changes nobody reviewed."
echo "2. The live site and the public repo"
MAIN="$(main_now)"
[[ "$MAIN" =~ ^[0-9a-f]{40}$ ]] || stop "the public repo does not answer."
[[ "$MAIN" != "$WANT" ]] || stop "this version is in the public repo already."
[[ "$(health)" == "$MAIN" ]] || stop "the live version is not the one in the public repo."
git merge-base --is-ancestor "$MAIN" "$WANT" 2>/dev/null || stop "the public code has a commit that the lock does not have. An agent must put the lock on top and test it again."
DPL="$(deployment "$SITE" || true)"
[[ -n "$DPL" ]] || stop "the live deployment has no clear name, so there is no exact way back."
echo "   Live now: version ${MAIN:0:7}, deployment $DPL. This is the way back."
echo "3. Payouts to helpers are closed"
closed || stop "payouts to helpers do not read as closed. Run payout-ops close-all first."
STORE="$(store_mark || true)"; [[ -n "$STORE" ]] || stop "the settings name no store."
# prepare-undo holds favours in the store of this computer. In another store the hold would protect nothing.
[[ "$(node_modules/.bin/jiti scripts/payout-checklist.ts "$MAIN" 2>/dev/null || true)" =~ OK[[:space:]]+Same\ store ]] || stop "the store on this computer is not shown to be the live one, so an undo could not hold the old favours."
grep -q "the payment lock went out" "$GUARDED_RELEASE" 2>/dev/null || stop "the guarded copy of the earlier release file is missing."
echo "4. Your answer on the card"
A="$(answer)"; echo "   ${A:-none yet}"
if [[ "$MODE" == --check ]]; then echo "CHECK PASS. Nothing was changed."; exit 0; fi
[[ "$A" == "$YES" ]] || stop "the card does not say yes. Nothing was changed."

echo
echo "This publishes the payment lock to the public repo and to $SITE."
echo "It moves no money. Payouts to helpers stay closed. Campaign payouts keep their own switch."
read -r -p "Type publish lock to continue: " a; [[ "$a" == "publish lock" ]] || stop "nothing was changed."
[[ "$(main_now)" == "$MAIN" && "$(health)" == "$MAIN" && "$(deployment "$SITE" || true)" == "$DPL" ]] || stop "the live version changed while you were reading. Nothing was changed."

# The way back is written before the way forward.
mkdir -p "$STATE/retired-undo"
echo "$MAIN $DPL $WANT $STORE" >"$STATE/before"
# The undo of the earlier release goes back without prepare-undo. Put it away, and
# put a copy that refuses in its place. Turn both back if nothing goes out.
moved=(); n=0
for f in "${OLD_UNDO[@]}"; do n=$((n + 1)); if [[ -e "$f" ]]; then mv "$f" "$STATE/retired-undo/$n"; moved+=("$n"); fi; done
if [[ -e "$OLD_RELEASE" ]]; then mv "$OLD_RELEASE" "$STATE/retired-undo/release"; cp -p "$GUARDED_RELEASE" "$OLD_RELEASE"; fi
if ! git push origin "$WANT:refs/heads/main"; then
  if [[ "$(main_now || true)" == "$MAIN" ]]; then
    for n in ${moved[@]+"${moved[@]}"}; do mv "$STATE/retired-undo/$n" "${OLD_UNDO[$((n - 1))]}"; done
    if [[ -e "$STATE/retired-undo/release" ]]; then mv "$STATE/retired-undo/release" "$OLD_RELEASE"; fi
    rm -f "$STATE/before"
    stop "the push was refused. Nothing was published."
  fi
  echo "The push did not answer well, and the public repo is not as before. Waiting for the site."
fi
echo "Pushed. The site builds now. Keep this window open."
wait_for "$WANT" 120 || stop "the lock is not live after 10 minutes. The old version should still answer. To go back later, use the same start file with --undo."
echo "LIVE: the payment lock answers."
curl -fsS --max-time 25 -o /dev/null "$SITE/" || stop "the home page does not answer. To go back: the same start file with --undo"
closed || stop "payouts to helpers do not read as closed. Run payout-ops close-all now."
echo "DONE. Payouts to helpers are closed. To go back: the same start file with --undo"
