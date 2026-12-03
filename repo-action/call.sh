#!/usr/bin/env bash
# One POST to mgmt-api's /api/repo/<verb>. Retried only when mgmt-api did not
# answer (transport failure, 5xx, or a non-JSON body from the edge). A 4xx is
# mgmt-api saying no and fails at once with its reason.
#
# THE RETRY OUTLASTS A RESTART. It was three tries 4s apart, ~9s in all, and
# mgmt-api is down for 6-11s every time it redeploys: measured over 25
# redeploys on 2026-10-25, pm2 restart to healthy, none longer. Redeploys run
# about one an hour (39 on 10-21), so a call landing at the start of one lost
# every time: fleet-manager 0.34.59 and 0.34.60 published and never told
# hadoku_site, both on HTTP 502 inside a restart. The backoff below gives up
# after ~2 minutes, over ten times the worst measured window and enough for two
# restarts back to back. vault-fetch/fetch.sh keeps its short retry on purpose:
# it runs at job start and has a declared fallback for an unreachable broker.
#
# Both verbs are safe to repeat: promote to the same sha is a no-op, and a
# repeated redeploy or packages_updated is folded downstream.
set -euo pipefail
case "${REPO_ACTION_VERB:-}" in
  promote|notify) ;;
  *) echo "::error::verb must be promote or notify, got '${REPO_ACTION_VERB:-}'"; exit 1 ;;
esac
if [ -z "${REPO_ACTION_KEY:-}" ]; then
  echo "::error::service-key is empty: this repo's KEY_SERVICE_<REPO> secret is not set."
  exit 1
fi
url="${REPO_ACTION_BROKER}/api/repo/${REPO_ACTION_VERB}"
out="$RUNNER_TEMP/repo-action.$$"
# Seconds to wait before each retry; the length is the number of retries.
delays=(4 8 15 30 30 30)
# This machine's installation id goes beside the key: the edge pages when a
# key is used from a network it has not seen, unless the request carries an
# id it knows (report-tests/install-id.mjs). No file, or not 32 hex, sends none.
install=$(tr -d '[:space:]' 2>/dev/null < "${XDG_CONFIG_HOME:-$HOME/.config}/hadoku/install-id") || install=''
[[ $install =~ ^[0-9a-f]{32}$ ]] || install=''
tries=$(( ${#delays[@]} + 1 ))
for (( attempt = 1; attempt <= tries; attempt++ )); do
  code=$(curl -sS -m 60 -o "$out" -w '%{http_code}' -X POST \
    -A 'hadoku-ci-repo-action' \
    -H "X-User-Key: $REPO_ACTION_KEY" ${install:+-H "X-Hadoku-Install: $install"} \
    -H 'Content-Type: application/json' \
    --data "$REPO_ACTION_BODY" "$url" || true)
  [ -z "$code" ] && code='000'
  resp=$(cat "$out" 2>/dev/null || echo '')
  if printf '%s' "$resp" | jq -e . >/dev/null 2>&1; then is_json='yes'; else is_json='no'; fi
  case "$code" in
    000|5*) retry='yes' ;;
    *) [ "$is_json" = 'no' ] && retry='yes' || retry='no' ;;
  esac
  if [ "$retry" = 'yes' ] && [ "$attempt" -lt "$tries" ]; then
    wait=${delays[$((attempt - 1))]}
    echo "repo-action ${REPO_ACTION_VERB}: HTTP $code — retry $attempt/$((tries - 1)) in ${wait}s" >&2
    sleep "$wait"
    continue
  fi
  break
done
rm -f "$out"
# Safe to print: mgmt-api's answers carry repo names, shas and errors, never a credential.
if [ "$code" = '200' ] && [ "$is_json" = 'yes' ] && [ "$(printf '%s' "$resp" | jq -r .success)" = 'true' ]; then
  echo "repo-action ${REPO_ACTION_VERB}: $resp"
  { echo "response<<EOF_REPO_ACTION"; printf '%s\n' "$resp"; echo "EOF_REPO_ACTION"; } >> "$GITHUB_OUTPUT"
  exit 0
fi
if [ "$code" = '409' ] && [ "$is_json" = 'yes' ]; then
  # promote only: the default branch moved since the bot branch was cut. Exit 2
  # so a caller can rebase and retry; a plain refusal is exit 1.
  echo "repo-action ${REPO_ACTION_VERB}: not a fast-forward: $(printf '%s' "$resp" | jq -r '.error')" >&2
  exit 2
fi
if [ "$is_json" = 'yes' ]; then
  echo "::error::repo-action ${REPO_ACTION_VERB} refused (HTTP $code): $(printf '%s' "$resp" | jq -r '.error // .' | head -c 300)"
else
  echo "::error::repo-action ${REPO_ACTION_VERB}: no answer from mgmt-api after $tries tries over ~$(IFS=+; echo $(( ${delays[*]} )))s (HTTP $code; body: $(printf '%s' "$resp" | head -c 200 | tr '\n' ' '))"
fi
exit 1
