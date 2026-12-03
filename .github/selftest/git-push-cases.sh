#!/usr/bin/env bash
# Runs git-push's composite shell, EXTRACTED from action.yml, and the real
# push.sh behind it, against a throwaway origin whose pre-receive hook refuses
# the next N pushes the way GitHub did in issue #10 ("fatal error in
# commit_refs_rules"). Each case asserts the exit, the ref the origin ends up
# holding, and the backoff (a stand-in `sleep` records it; nothing waits).
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

python3 - "$root/git-push/action.yml" "$work/body.sh" <<'PY'
import sys, yaml
steps = yaml.safe_load(open(sys.argv[1]))["runs"]["steps"]
assert len(steps) == 1, "git-push is one step"
body = steps[0]["run"]
assert "${{" not in body, "an expression in the run body is untestable here"
open(sys.argv[2], "w").write(body)
PY

mkdir -p "$work/bin"
printf '#!/bin/sh\necho "sleep $*" >> "$SLEEPS"\n' > "$work/bin/sleep"
chmod +x "$work/bin/sleep"

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
fails=0

# fresh: an origin holding main at one commit, and a clone of it one commit ahead.
fresh() {
  rm -rf "$work/origin.git" "$work/co"
  git init -q --bare -b main "$work/origin.git"
  git init -q -b main "$work/co"
  git -C "$work/co" commit -q --allow-empty -m one
  git -C "$work/co" push -q "$work/origin.git" HEAD:main
  git -C "$work/co" remote add origin "$work/origin.git"
  git -C "$work/co" fetch -q origin
  git -C "$work/co" commit -q --allow-empty -m two
  echo 0 > "$work/rejects"
  cat > "$work/origin.git/hooks/pre-receive" <<HOOK
#!/usr/bin/env bash
n=\$(cat "$work/rejects")
[ "\$n" = 0 ] && exit 0
[ "\$n" = -1 ] || echo \$((n - 1)) > "$work/rejects"
echo "fatal error in commit_refs_rules"
exit 1
HOOK
  chmod +x "$work/origin.git/hooks/pre-receive"
}

# case_ <name> <rejects: n|-1> <want-exit> <want-sleeps> <ref> <want-ref-sha: HEAD|BEFORE|NONE> [refspec force]
case_() {
  local name=$1 rejects=$2 want_rc=$3 want_sleeps=$4 ref=$5 want=$6 refspec=${7-HEAD:refs/heads/main} force=${8-false}
  echo "$rejects" > "$work/rejects"; : > "$work/sleeps"
  local before head want_sha
  before=$(git -C "$work/origin.git" rev-parse -q --verify "$ref^{commit}" || echo NONE)
  head=$(git -C "$work/co" rev-parse HEAD)
  case "$want" in HEAD) want_sha=$head ;; BEFORE) want_sha=$before ;; *) want_sha=$want ;; esac
  local rc=0
  (cd "$work/co" && env PATH="$work/bin:$PATH" SLEEPS="$work/sleeps" \
    GITHUB_ACTION_PATH="$root/git-push" REFSPEC="$refspec" REMOTE=origin FORCE="$force" \
    bash -e -o pipefail "$work/body.sh") > "$work/log" 2>&1 || rc=$?
  local sleeps got
  sleeps=$(tr '\n' ' ' < "$work/sleeps")
  got=$(git -C "$work/origin.git" rev-parse -q --verify "$ref^{commit}" || echo NONE)
  if [ "$rc" != "$want_rc" ] || [ "$sleeps" != "$want_sleeps" ] || [ "$got" != "$want_sha" ]; then
    echo "FAIL $name: exit=$rc sleeps='$sleeps' $ref=$got (wanted exit=$want_rc sleeps='$want_sleeps' $ref=$want_sha)"
    sed 's/^/    /' "$work/log"
    fails=$((fails + 1))
  else
    echo "ok   $name"
  fi
}

all='sleep 5 sleep 15 sleep 30 '
fresh; case_ 'accepted at once'                         0  0 ''                refs/heads/main HEAD
fresh; case_ 'refused once, then accepted'              1  0 'sleep 5 '        refs/heads/main HEAD
fresh; case_ 'refused three times, then accepted'       3  0 "$all"            refs/heads/main HEAD
fresh; case_ 'refused every time: fails after 4 tries' -1  1 "$all"            refs/heads/main BEFORE
grep -q '::error::git push origin HEAD:refs/heads/main refused 4 times' "$work/log" \
  || { echo "FAIL the exhausted retry does not say so"; sed 's/^/    /' "$work/log"; fails=$((fails + 1)); }
# The actions-release shape: an annotated tag force-moved.
fresh
echo 0 > "$work/rejects"
git -C "$work/co" tag -a v1 HEAD~1 -m old && git -C "$work/co" push -q origin refs/tags/v1
git -C "$work/co" tag -a -f v1 HEAD -m new >/dev/null
case_ 'a moved tag needs force: refused, as git does'   0  1 "$all"            refs/tags/v1 BEFORE refs/tags/v1 false
case_ 'a moved tag, forced, refused once'               1  0 'sleep 5 '        refs/tags/v1 HEAD   refs/tags/v1 true
fresh; case_ "force 'yes' is refused before any push"   0  1 ''                refs/heads/main BEFORE HEAD:refs/heads/main yes
fresh; case_ 'an empty refspec is refused'              0  1 ''                refs/heads/main BEFORE '' false

if [ "$fails" -gt 0 ]; then
  echo "::error::$fails git-push case(s) failed"
  exit 1
fi
echo "all git-push cases pass"
