#!/usr/bin/env bash
# Every keyed call this repo makes to hadoku.me sends the machine's
# installation id (`X-Hadoku-Install`) beside `X-User-Key`, read from
# $XDG_CONFIG_HOME/hadoku/install-id (default ~/.config), and only when that
# file holds 32 lowercase hex: the edge pages when a key is used from a network
# it has not seen unless the request carries an id it knows.
#
# Each caller runs for real (the scripts, the shell EXTRACTED from action.yml,
# the .mjs files) against a local HTTP stand-in that records the headers of
# every request, under four machines: an id in ~/.config, an id under
# XDG_CONFIG_HOME (which wins), a malformed file, and no file at all.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
server_pid=
trap '[ -z "$server_pid" ] || kill "$server_pid" 2>/dev/null; rm -rf "$work"' EXIT

# The stand-in answers every request with a body each caller reads as success,
# and appends {key, install} per request to $work/seen.
cat > "$work/stub.py" <<'PY'
import http.server, json, sys
seen, port_file = sys.argv[1], sys.argv[2]
BODY = json.dumps({'success': True, 'value': 'v', 'inserted': 1, 'run': None, 'tag': 'live'}).encode()
class H(http.server.BaseHTTPRequestHandler):
    def answer(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n: self.rfile.read(n)
        with open(seen, 'a') as f:
            f.write(json.dumps({'path': self.path, 'key': self.headers.get('X-User-Key'),
                                'install': self.headers.get('X-Hadoku-Install')}) + '\n')
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(BODY)))
        self.end_headers()
        self.wfile.write(BODY)
    do_GET = do_POST = answer
    def log_message(self, *a): pass
s = http.server.HTTPServer(('127.0.0.1', 0), H)
open(port_file, 'w').write(str(s.server_address[1]))
s.serve_forever()
PY
python3 "$work/stub.py" "$work/seen" "$work/port" &
server_pid=$!
for _ in $(seq 1 40); do [ -s "$work/port" ] && break; timeout 0.25 tail -f /dev/null || true; done
stub="http://127.0.0.1:$(cat "$work/port")"

python3 - "$root" "$work" <<'PY'
import sys, yaml
root, work = sys.argv[1], sys.argv[2]
def body(action, step_id=None):
    steps = yaml.safe_load(open(f'{root}/{action}/action.yml'))['runs']['steps']
    step = steps[0] if step_id is None else next(s for s in steps if s.get('id') == step_id)
    assert '${{' not in step['run'], f'an expression in {action} run body is untestable here'
    return step['run']
open(f'{work}/report-job.sh', 'w').write(body('report-job'))
open(f'{work}/report-e2e-post.sh', 'w').write(body('report-e2e', 'post'))
PY

# report-job posts to a fixed https://hadoku.me; send it to the stand-in.
real_curl=$(command -v curl)
mkdir "$work/bin"
cat > "$work/bin/curl" <<SH
#!/usr/bin/env bash
args=(); for a in "\$@"; do args+=("\${a/https:\/\/hadoku.me/$stub}"); done
exec "$real_curl" "\${args[@]}"
SH
chmod +x "$work/bin/curl"

ID_HOME=0123456789abcdef0123456789abcdef
ID_XDG=fedcba9876543210fedcba9876543210
for m in home xdg malformed absent; do mkdir -p "$work/$m/home/.config/hadoku" "$work/$m/tmp"; done
printf '%s\n' "$ID_HOME" > "$work/home/home/.config/hadoku/install-id"
printf '%s\n' "$ID_HOME" > "$work/xdg/home/.config/hadoku/install-id"
mkdir -p "$work/xdg/cfg/hadoku"; printf '  %s\n' "$ID_XDG" > "$work/xdg/cfg/hadoku/install-id"
printf 'not-an-install-id\n' > "$work/malformed/home/.config/hadoku/install-id"
rm -r "$work/absent/home/.config"

# What report-e2e's own parse step writes, from one of its fixtures.
REPORT_PATH="$root/report-e2e/fixtures/vitest-report.json" RUNNER=vitest SKIP_ALLOW=null \
  node "$root/report-e2e/parse.mjs" > "$work/parsed.json"

# Runs one caller on one machine. Common env first; the caller's own after.
call() {
  local machine=$1; shift
  local d="$work/$machine"
  : > "$work/seen"
  local xdg=()
  [ "$machine" = xdg ] && xdg=(XDG_CONFIG_HOME="$d/cfg")
  cp "$work/parsed.json" "$d/tmp/report-e2e-parsed.json"
  env -i PATH="$work/bin:$PATH" HOME="$d/home" RUNNER_TEMP="$d/tmp" GITHUB_OUTPUT="$d/tmp/out" \
    "${xdg[@]}" "$@" > "$work/log" 2>&1 || echo "(exit $?)" >> "$work/log"
}

fails=0
check() { # <caller> <machine> <want id or ''>
  local got n
  n=$(jq -s 'map(select(.key == "k")) | length' "$work/seen")
  got=$(jq -s -r 'map(select(.key == "k") | .install // "") | unique | join(",")' "$work/seen")
  if [ "$n" -lt 1 ] || [ "$got" != "$3" ]; then
    echo "FAIL $1 on $2: $n keyed request(s), X-Hadoku-Install='$got' (wanted '$3')"
    sed 's/^/    /' "$work/log"
    fails=$((fails + 1))
  elif grep -q -e "$ID_HOME" -e "$ID_XDG" "$work/log"; then
    echo "FAIL $1 on $2: the install id reached the log"
    fails=$((fails + 1))
  else
    echo "ok   $1 on $2: $([ -n "$3" ] && echo 'sends it' || echo 'sends none')"
  fi
}

for machine in home xdg malformed absent; do
  case $machine in home) want=$ID_HOME ;; xdg) want=$ID_XDG ;; *) want='' ;; esac
  call "$machine" REPO_ACTION_VERB=notify REPO_ACTION_KEY=k REPO_ACTION_BODY='{}' REPO_ACTION_BROKER="$stub" \
    bash "$root/repo-action/call.sh"
  check repo-action "$machine" "$want"
  call "$machine" HADOKU_VAULT_KEY=k VAULT_BROKER="$stub" bash "$root/vault-fetch/fetch.sh" SOME_SECRET "$work/$machine/tmp/secret"
  check vault-fetch "$machine" "$want"
  call "$machine" WAIT_URL="$stub/app/version.json" WAIT_EXPECT=live WAIT_JQ=.tag WAIT_KEY=k \
    bash "$root/wait-for-live/wait.sh"
  check wait-for-live "$machine" "$want"
  call "$machine" JOB_NAME=selftest:install SERVICE_KEY=k OUTCOME=success STARTED_AT= ERROR_MESSAGE= \
    TIMEOUT_MINUTES= EXTRA_JOBS= RUN_ID=1 RUN_URL=https://example.invalid/run bash "$work/report-job.sh"
  check report-job "$machine" "$want"
  call "$machine" SERVICE_KEY=k ENDPOINT="$stub/health/api/e2e/results" APP=a REPO=o/r GH_RUN_ID=1 \
    RUN_ATTEMPT=1 NIGHTLY_RUN_ID= bash "$work/report-e2e-post.sh"
  check 'report-e2e rows' "$machine" "$want"
  call "$machine" OUT="$work/$machine/tmp/window.json" ENDPOINT="$stub/health/api/e2e/results" SERVICE_KEY=k \
    APP=a HEAD_SHA=abc REPO=o/r node "$root/report-e2e/window.mjs"
  check 'report-e2e window' "$machine" "$want"
  call "$machine" PARSED="$work/parsed.json" WINDOW= POST_FAILURES="$work/$machine/tmp/pf.json" POST=true \
    SERVICE_KEY=k ENDPOINT="$stub/health/api/e2e/results" APP=a REPO=o/r RUNNER=vitest GH_RUN_ID=1 \
    node "$root/report-e2e/evidence.mjs"
  check 'report-e2e run record' "$machine" "$want"
done

if [ "$fails" -gt 0 ]; then echo "::error::$fails install-id case(s) failed"; exit 1; fi
echo "all install-id cases passed"
