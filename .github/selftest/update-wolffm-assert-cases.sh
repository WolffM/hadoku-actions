#!/usr/bin/env bash
# Runs update-wolffm's latest-version assert against registry fixtures, WITHOUT
# the composite wrapper. The body is EXTRACTED from action.yml on every run,
# never retyped: a copy here would keep passing after the action changed under
# it.
#
# npm is a stand-in on PATH that answers `npm view <name> ...` from a fixture,
# so each case pins what the registry says was published, and when, relative
# to the moment the update resolved. A release published mid-run must pass
# (its own dispatch bumps it, #1); real drift must still fail.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

python3 - "$root/update-wolffm/action.yml" "$work/body.sh" <<'PY'
import sys, yaml
steps = yaml.safe_load(open(sys.argv[1]))["runs"]["steps"]
body = next(s for s in steps if s.get("id") == "assert")["run"]
# The env block is where expressions belong. One in the body would be
# substituted by the runner and NOT by this harness, so the two would differ.
assert "${{" not in body, "an expression in the run body is untestable here"
open(sys.argv[2], "w").write(body)
PY

mkdir "$work/bin"
cat > "$work/bin/npm" <<'SH'
#!/usr/bin/env bash
[ -n "${ARGS:-}" ] && echo "$*" >> "$ARGS"
cat "$FIXTURE" 2>/dev/null || exit 1
SH
chmod +x "$work/bin/npm"

git init -q "$work/repo"
cat > "$work/repo/package.json" <<'JSON'
{ "name": "selftest", "devDependencies": { "@wolffm/themes": "^5.12.19" } }
JSON
git -C "$work/repo" add package.json

resolved=$(date -u +%s)
iso() { date -u -d "@$(( resolved + $1 ))" +%Y-%m-%dT%H:%M:%SZ; }
fails=0

# case_ <name> <want-exit> <resolved-at> <fixture json, or '' for an unreachable registry>
case_() {
  local name=$1 want_rc=$2 at=$3 fixture=$4 rc=0
  if [ -n "$fixture" ]; then printf '%s' "$fixture" > "$work/fixture"; else rm -f "$work/fixture"; fi
  (cd "$work/repo" && env PATH="$work/bin:$PATH" FIXTURE="$work/fixture" RESOLVED_AT="$at" ARGS="${ARGS:-}" \
    GITHUB_ACTION_PATH="$root/update-wolffm" \
    bash -e -o pipefail "$work/body.sh") > "$work/log" 2>&1 || rc=$?
  if [ "$rc" != "$want_rc" ]; then
    echo "FAIL $name: exit=$rc (wanted $want_rc)"
    sed 's/^/    /' "$work/log"
    fails=$((fails + 1))
  else
    echo "ok   $name"
  fi
}

old=$(iso -86400); prev=$(iso -3600); mid=$(iso 300)

case_ 'at latest'                                      0 "$resolved" \
  "{\"version\":\"5.12.19\",\"time\":{\"5.12.18\":\"$old\",\"5.12.19\":\"$prev\"}}"
case_ 'behind a release that predates the run'         1 "$resolved" \
  "{\"version\":\"5.12.20\",\"time\":{\"5.12.19\":\"$old\",\"5.12.20\":\"$prev\"}}"
# 2026-10-23: a burst published 5.12.20 while the job ran.
case_ 'latest published mid-run'                       0 "$resolved" \
  "{\"version\":\"5.12.20\",\"time\":{\"5.12.19\":\"$prev\",\"5.12.20\":\"$mid\"}}"
case_ 'latest mid-run, but an older miss predates it'  1 "$resolved" \
  "{\"version\":\"5.12.21\",\"time\":{\"5.12.19\":\"$old\",\"5.12.20\":\"$prev\",\"5.12.21\":\"$mid\"}}"
# The registry's metadata lags a publish; a release seconds before the update
# resolved is one it may not have seen, and its own dispatch is in flight.
case_ 'published seconds before the update resolved'   0 "$resolved" \
  "{\"version\":\"5.12.20\",\"time\":{\"5.12.19\":\"$prev\",\"5.12.20\":\"$(iso -30)\"}}"
case_ 'an earlier prerelease is not a miss'           0 "$resolved" \
  "{\"version\":\"5.12.20\",\"time\":{\"5.12.19\":\"$prev\",\"5.12.20-rc.1\":\"$prev\",\"5.12.20\":\"$mid\"}}"
case_ 'no publish times from the registry'             1 "$resolved" \
  '{"version":"5.12.20"}'
case_ 'no resolved-at: nothing is forgiven'            1 '' \
  "{\"version\":\"5.12.20\",\"time\":{\"5.12.19\":\"$prev\",\"5.12.20\":\"$mid\"}}"
case_ 'registry unreachable'                           1 "$resolved" ''

# An @hadoku/* alias resolves from npmjs, so it is judged by what npmjs has:
# GitHub Packages a release ahead must not make it stale (cardtable,
# 2026-11-05: "declares npm:@hadoku/themes@5.13.29, latest is 5.13.30").
cat > "$work/repo/package.json" <<'JSON'
{ "name": "selftest", "devDependencies": { "@wolffm/themes": "npm:@hadoku/themes@5.13.29" } }
JSON
rm -f "$work/args"
ARGS="$work/args" case_ 'an @hadoku alias at npmjs latest'  0 "$resolved" \
  "{\"version\":\"5.13.29\",\"time\":{\"5.13.28\":\"$old\",\"5.13.29\":\"$prev\"}}"
if ! grep -q '^view @hadoku/themes version time --json --registry=https://registry.npmjs.org$' "$work/args"; then
  echo "FAIL an @hadoku alias is read from npmjs, by its @hadoku name — npm was asked:"
  sed 's/^/    /' "$work/args"
  fails=$((fails + 1))
else
  echo "ok   an @hadoku alias is read from npmjs, by its @hadoku name"
fi
ARGS='' case_ 'an @hadoku alias behind npmjs latest'  1 "$resolved" \
  "{\"version\":\"5.13.30\",\"time\":{\"5.13.29\":\"$old\",\"5.13.30\":\"$prev\"}}"

# "On" a version is what the LOCKFILE resolves: a published package keeps its
# floor through a bump (keep-floors.mjs), so `^5.12.19` resolving the latest
# is at latest, and the same range resolving an older one is stale.
# lock <resolved version, as the lockfile writes it>
lock() {
  cat > "$work/repo/pnpm-lock.yaml" <<YAML
lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@wolffm/themes':
        specifier: $2
        version: $1
YAML
}
cat > "$work/repo/package.json" <<'JSON'
{ "name": "selftest", "dependencies": { "@wolffm/themes": "^5.12.19" } }
JSON
lock '5.12.21(react@19.2.0)' '^5.12.19'
case_ 'a kept floor whose lockfile resolves latest'    0 "$resolved" \
  "{\"version\":\"5.12.21\",\"time\":{\"5.12.19\":\"$old\",\"5.12.21\":\"$prev\"}}"
lock '5.12.20(react@19.2.0)' '^5.12.19'
case_ 'a kept floor whose lockfile is a release behind' 1 "$resolved" \
  "{\"version\":\"5.12.21\",\"time\":{\"5.12.20\":\"$old\",\"5.12.21\":\"$prev\"}}"
case_ 'a lockfile behind only a mid-run release'       0 "$resolved" \
  "{\"version\":\"5.12.21\",\"time\":{\"5.12.20\":\"$prev\",\"5.12.21\":\"$mid\"}}"
# The range names the latest and the lockfile does not resolve it: the
# manifest was edited by hand and never installed.
cat > "$work/repo/package.json" <<'JSON'
{ "name": "selftest", "dependencies": { "@wolffm/themes": "^5.12.21" } }
JSON
case_ 'the range names latest, the lockfile does not'  1 "$resolved" \
  "{\"version\":\"5.12.21\",\"time\":{\"5.12.20\":\"$old\",\"5.12.21\":\"$prev\"}}"
cat > "$work/repo/package.json" <<'JSON'
{ "name": "selftest", "dependencies": { "@wolffm/themes": "npm:@hadoku/themes@^5.12.19" } }
JSON
lock "'@hadoku/themes@5.12.21(react@19.2.0)'" 'npm:@hadoku/themes@^5.12.19'
case_ 'an aliased kept floor whose lockfile resolves latest' 0 "$resolved" \
  "{\"version\":\"5.12.21\",\"time\":{\"5.12.19\":\"$old\",\"5.12.21\":\"$prev\"}}"
# A manifest the lockfile does not list as an importer is judged by its range.
mkdir -p "$work/repo/fixtures/app"
cat > "$work/repo/fixtures/app/package.json" <<'JSON'
{ "name": "fixture", "dependencies": { "@wolffm/themes": "^5.12.19" } }
JSON
git -C "$work/repo" add fixtures/app/package.json
case_ 'a manifest outside the workspace is judged by its range' 1 "$resolved" \
  "{\"version\":\"5.12.21\",\"time\":{\"5.12.19\":\"$old\",\"5.12.21\":\"$prev\"}}"

if [ "$fails" -gt 0 ]; then
  echo "::error::$fails update-wolffm assert case(s) failed"
  exit 1
fi
echo "all update-wolffm assert cases pass"
