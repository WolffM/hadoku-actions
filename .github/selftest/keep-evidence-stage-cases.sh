#!/usr/bin/env bash
# keep-evidence/stage.sh against real trees: what lands in the tarball, where,
# and what an empty match does. Runs anywhere: bash .github/selftest/keep-evidence-stage-cases.sh
set -euo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd)
stage_sh="$here/keep-evidence/stage.sh"
fail=0
t=$(mktemp -d)
trap 'rm -rf "$t"' EXIT

run() { # name paths [if-none] -> sets OUT (the GITHUB_OUTPUT file); returns stage.sh's status
  OUT="$t/out-$RANDOM"
  : > "$OUT"
  ( cd "$t/ws" && GITHUB_WORKSPACE="$t/ws" RUNNER_TEMP="$t/rt" GITHUB_OUTPUT="$OUT" \
      KEEP_NAME="$1" KEEP_PATHS="$2" KEEP_IF_NONE="${3:-warn}" bash "$stage_sh" ) > "$t/log" 2>&1
}
out() { sed -n "s/^$1=//p" "$OUT"; }
check() { # description condition...
  local d=$1; shift
  if "$@"; then echo "ok   $d"; else echo "FAIL $d"; cat "$t/log"; echo "  got: $(listing 2>/dev/null)"; fail=1; fi
}
listing() { tar -tzf "$(out tarball)" | sed 's|^\./||' | grep -v -e '/$' -e '^$' | LC_ALL=C sort | tr '\n' ' '; }

mkdir -p "$t/ws/e2e/.run/test-results/spec a" "$t/ws/e2e/.run/videos" "$t/ws/logs" "$t/rt/jvm"
echo trace > "$t/ws/e2e/.run/test-results/spec a/trace.zip"
echo vid > "$t/ws/e2e/.run/videos/alice.webm"
echo hidden > "$t/ws/e2e/.run/.state.json"
echo log > "$t/ws/logs/server.log"
echo jvm > "$t/rt/jvm/report.json"

run forge-e2e-evidence-1-1 $'e2e/.run/test-results/**\ne2e/.run/*.json\n  logs/  \n\n'"$t/rt/jvm/report.json"$'\nmissing/**\n!logs/server.log'
check 'globs, a hidden file, a directory, a RUNNER_TEMP file; a miss and an exclusion skipped' \
  test "$(listing)" = "_runner_temp/jvm/report.json e2e/.run/.state.json e2e/.run/test-results/spec a/trace.zip logs/server.log "
check 'the count is files only' test "$(out files)" = 4
check 'the exclusion warns' grep -q 'takes no exclusions' "$t/log"
check 'the tarball is named after the evidence' test "$(basename "$(out tarball)")" = forge-e2e-evidence-1-1.tar.gz

run 'a/b' 'e2e/.run/videos/*.webm'
check 'a slash in the name is flattened' test "$(basename "$(out tarball)")" = a-b.tar.gz

run 'nothing' 'nope/**'
check 'no match warns, exits 0, files=0, no tarball' \
  bash -c "[ \"\$(sed -n 's/^files=//p' '$OUT')\" = 0 ] && ! grep -q '^tarball=' '$OUT' && grep -q 'no files matched' '$t/log'"

if run 'nothing' 'nope/**' error; then echo "FAIL if-no-files-found=error exits non-zero"; fail=1; else echo "ok   if-no-files-found=error exits non-zero"; fi

run 'all-temp' "$t/rt/**"
check 'a RUNNER_TEMP glob never takes in the staging tree itself' \
  test "$(listing)" = "_runner_temp/jvm/report.json "

if run 'x' 'logs/' bogus; then echo "FAIL a bad if-no-files-found is refused"; fail=1; else echo "ok   a bad if-no-files-found is refused"; fi

exit "$fail"
