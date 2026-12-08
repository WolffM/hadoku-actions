#!/usr/bin/env bash
# Runs update-wolffm's commit-and-promote shell against a throwaway origin,
# WITHOUT the composite wrapper. The body is EXTRACTED from action.yml on every
# run, never retyped: a copy here would keep passing after the action changed
# under it.
#
# repo-action/call.sh is a stand-in that records the promote and fast-forwards
# the origin's main onto the bot branch, so each case asserts whether a promote
# happened at all — the 2026-10-28 re-run that conflicted with its own landed
# commit must end green WITHOUT one, and a real conflict must still fail.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

python3 - "$root/update-wolffm/action.yml" "$work/body.sh" <<'PY'
import sys, yaml
steps = yaml.safe_load(open(sys.argv[1]))["runs"]["steps"]
body = next(s for s in steps if s.get("id") == "commit")["run"]
# The env block is where expressions belong. One in the body would be
# substituted by the runner and NOT by this harness, so the two would differ.
assert "${{" not in body, "an expression in the run body is untestable here"
open(sys.argv[2], "w").write(body)
PY

mkdir -p "$work/action/update-wolffm" "$work/action/repo-action" "$work/action/git-push"
# The real already-on.mjs and the lockfile reader it imports.
cp "$root/update-wolffm/"*.mjs "$work/action/update-wolffm/"
# The real push retry, not a stand-in: the push-refused cases below test it.
cp "$root/git-push/push.sh" "$work/action/git-push/push.sh"
cat > "$work/action/repo-action/call.sh" <<'SH'
#!/usr/bin/env bash
# mgmt-api waits for the branch to read as the commit this attempt pushed, so
# the body must name it (hadoku_site#738).
want="{\"branch\":\"bot/update-wolffm\",\"sha\":\"$(git rev-parse HEAD)\"}"
[ "$REPO_ACTION_BODY" = "$want" ] || { echo "promote body $REPO_ACTION_BODY, want $want" >&2; exit 1; }
echo promote >> "$PROMOTES"
git push -q origin HEAD:refs/heads/main
SH

# A stand-in `sleep` on PATH: the push retry's backoff is real seconds on a
# runner and nothing here should wait for it.
mkdir -p "$work/bin"
printf '#!/bin/sh\necho "sleep $*" >> "$SLEEPS"\n' > "$work/bin/sleep"
chmod +x "$work/bin/sleep"

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
fails=0

# state <dir> <task-ui-components> <themes> <themes integrity> [<floors: task-ui-components> <themes>]
# The versions are what the lockfile resolves. The manifest's ranges name the
# same versions unless floors are given, which is a bump that kept them
# (keep-floors.mjs): then only the lockfile differs between two states.
state() {
  local tuc_floor=${5:-$2} themes_floor=${6:-$3}
  cat > "$1/package.json" <<JSON
{
  "name": "selftest",
  "devDependencies": {
    "@wolffm/task-ui-components": "^$tuc_floor",
    "@wolffm/themes": "^$themes_floor"
  }
}
JSON
  cat > "$1/pnpm-lock.yaml" <<YAML
lockfileVersion: '9.0'

importers:

  .:
    devDependencies:
      '@wolffm/task-ui-components':
        specifier: ^$tuc_floor
        version: $2
      '@wolffm/themes':
        specifier: ^$themes_floor
        version: $3

packages:

  '@wolffm/task-ui-components@$2':
    resolution: {integrity: sha512-tuc}

  '@wolffm/themes@$3':
    resolution: {integrity: sha512-$4}
YAML
}

# commit_on_main <state args...>: someone lands a commit on origin's main.
commit_on_main() {
  rm -rf "$work/other"
  git clone -q "$work/origin.git" "$work/other"
  state "$work/other" "$@"
  git -C "$work/other" commit -qam "landed on main"
  git -C "$work/other" push -q origin HEAD:main
}

# reject_bot_pushes <n>: the origin refuses the next <n> pushes of a bot/*
# branch the way GitHub did on 11-24 (watchparty 45501211241, "Internal
# Server Error") and 12-01 (bomberman 46691349599, "fatal error in
# commit_refs_rules"): `! [remote rejected]`, push exits 1. -1 refuses every one.
REJECTS=0
reject_bot_pushes() { REJECTS=$1; }

# case_ <name> <want-exit> <want-changed> <want-promotes> <main-moves: none|args...> -- <bump args...>
# The checkout is taken BEFORE main moves, as a dispatch pins it.
case_() {
  local name=$1 want_rc=$2 want_changed=$3 want_promotes=$4; shift 4
  local moves=()
  while [ "$1" != -- ]; do moves+=("$1"); shift; done; shift
  rm -rf "$work/origin.git" "$work/seed" "$work/co"
  git init -q --bare -b main "$work/origin.git"
  git init -q -b main "$work/seed"
  state "$work/seed" 4.20.5 5.12.18 old
  git -C "$work/seed" add -A && git -C "$work/seed" commit -qm seed
  git -C "$work/seed" push -q "$work/origin.git" HEAD:main
  git clone -q "$work/origin.git" "$work/co"
  [ "${moves[0]}" = none ] || commit_on_main "${moves[@]}"
  echo "$REJECTS" > "$work/rejects"
  cat > "$work/origin.git/hooks/pre-receive" <<HOOK
#!/usr/bin/env bash
grep -q ' refs/heads/bot/' || exit 0
n=\$(cat "$work/rejects")
[ "\$n" = 0 ] && exit 0
[ "\$n" = -1 ] || echo \$((n - 1)) > "$work/rejects"
echo "fatal error in commit_refs_rules"
exit 1
HOOK
  chmod +x "$work/origin.git/hooks/pre-receive"
  state "$work/co" "$@"
  : > "$work/promotes"; : > "$work/out"; : > "$work/sleeps"
  local rc=0
  (cd "$work/co" && env PATH="$work/bin:$PATH" SLEEPS="$work/sleeps" \
    PROMOTES="$work/promotes" GITHUB_OUTPUT="$work/out" \
    GITHUB_ACTION_PATH="$work/action/update-wolffm" \
    BOT_BRANCH=bot/update-wolffm DEFAULT_BRANCH=main \
    REPO_ACTION_KEY=k REPO_ACTION_BROKER=https://example.invalid/mgmt REPO_ACTION_VERB=promote \
    bash -e -o pipefail "$work/body.sh") > "$work/log" 2>&1 || rc=$?
  local changed promotes
  changed=$(sed -n 's/^changed=//p' "$work/out")
  promotes=$(wc -l < "$work/promotes" | tr -d ' ')
  # One backoff per refusal, and four tries at most: 5, 15, 30 s between them.
  local sleeps want_sleeps
  sleeps=$(tr '\n' ' ' < "$work/sleeps")
  case "$REJECTS" in
    0) want_sleeps='' ;; 1) want_sleeps='sleep 5 ' ;;
    2) want_sleeps='sleep 5 sleep 15 ' ;; *) want_sleeps='sleep 5 sleep 15 sleep 30 ' ;;
  esac
  if [ "$rc" != "$want_rc" ] || [ "$changed" != "$want_changed" ] || [ "$promotes" != "$want_promotes" ] || [ "$sleeps" != "$want_sleeps" ]; then
    echo "FAIL $name: exit=$rc changed=$changed promotes=$promotes sleeps='$sleeps' (wanted exit=$want_rc changed=$want_changed promotes=$want_promotes sleeps='$want_sleeps')"
    sed 's/^/    /' "$work/log"
    fails=$((fails + 1))
  else
    echo "ok   $name"
  fi
}

case_ 'a fresh bump is promoted'                       0 true  1 none                  -- 4.20.6 5.12.19 new
case_ 'nothing to bump: no commit, no promote'         0 false 0 none                  -- 4.20.5 5.12.18 old
# 2026-10-28: attempt 1 landed the bump, attempt 2 replayed it from the stale
# dispatch checkout and its lockfile came out different.
case_ 're-run after a landed bump, lockfile differs'   0 false 0 4.20.6 5.12.19 landed -- 4.20.6 5.12.19 new
case_ 're-run after a landed bump, identical'          0 false 0 4.20.6 5.12.19 new    -- 4.20.6 5.12.19 new
case_ 'main already moved PAST the bump'               0 false 0 4.20.7 5.13.0 later   -- 4.20.6 5.12.19 new
# main carries only part of the bump: task-ui-components is still older there.
case_ 'main carries part of the bump: a real conflict' 1 ''    0 4.20.5 5.12.19 landed -- 4.20.6 5.12.19 new
case_ 'main moved elsewhere, lockfile-only bump'       1 ''    0 4.20.5 5.12.18 other  -- 4.20.5 5.12.18 new
# A bump that kept its floors commits the lockfile alone (2026-12-08): the
# same four answers, read from the lockfile's own versions.
F='4.20.5 5.12.18'
case_ 'a lockfile-only bump is promoted'               0 true  1 none                          -- 4.20.6 5.12.19 new $F
case_ 're-run after a landed lockfile-only bump'       0 false 0 4.20.6 5.12.19 landed $F     -- 4.20.6 5.12.19 new $F
case_ 'main moved PAST a lockfile-only bump'           0 false 0 4.20.7 5.13.0 later $F       -- 4.20.6 5.12.19 new $F
case_ 'main carries part of a lockfile-only bump'      1 ''    0 4.20.5 5.12.19 landed $F     -- 4.20.6 5.12.19 new $F
# hadoku-actions#10: a server-side refusal of the bot-branch push is retried.
reject_bot_pushes 1
case_ 'bot push refused once, then accepted'           0 true  1 none                  -- 4.20.6 5.12.19 new
reject_bot_pushes 3
case_ 'bot push refused three times, then accepted'    0 true  1 none                  -- 4.20.6 5.12.19 new
reject_bot_pushes -1
case_ 'bot push refused every time: fails, no promote' 1 ''    0 none                  -- 4.20.6 5.12.19 new
reject_bot_pushes 0

if [ "$fails" -gt 0 ]; then
  echo "::error::$fails update-wolffm case(s) failed"
  exit 1
fi
echo "all update-wolffm cases pass"
