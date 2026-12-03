#!/usr/bin/env bash
# `git push "$@"`, retried when the remote refuses it. Run from the checkout.
#
# GitHub refuses a push now and then for reasons of its own: in 777
# update-wolffm runs 11-24..12-01 it answered `! [remote rejected]` twice,
# "Internal Server Error" (watchparty 45501211241) and "fatal error in
# commit_refs_rules" (bomberman 46691349599, a repo with no ruleset at all),
# and the next run passed both times with nothing changed (issue #10). So
# every failed push is retried, four tries 5, 15 and 30 s apart, ~50 s in all.
# A refusal no retry can change (a protected ref, a non-fast-forward) fails
# the same way, 50 s later. Only repeatable pushes belong here: a ref set to
# a given sha, a force-push, a tag.
set -euo pipefail
[ "$#" -gt 0 ] || { echo "::error::git-push: nothing to push (give git push's own arguments)"; exit 1; }
delays=(5 15 30)
for (( i = 0; ; i++ )); do
  git push "$@" && exit 0
  if [ "$i" -ge "${#delays[@]}" ]; then
    echo "::error::git push $* refused $((i + 1)) times"
    exit 1
  fi
  echo "::warning::git push $* refused (try $((i + 1))); retrying in ${delays[$i]}s"
  sleep "${delays[$i]}"
done
