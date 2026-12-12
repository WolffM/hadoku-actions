#!/usr/bin/env bash
# Gather the files a run wants kept into one gzipped tarball.
#
# KEEP_PATHS is newline-separated, globs allowed (`**` included), hidden files
# and directories included. A relative path is the workspace's and keeps its
# place in the archive; an absolute one under RUNNER_TEMP goes under
# `_runner_temp/`, any other absolute one under `_abs/`. A path that matches
# nothing is skipped, and so is a line starting with `!` (no exclusions).
#
# Writes to GITHUB_OUTPUT: files (a count), root (the staged tree, for the
# artifact fallback), tarball and bytes. KEEP_IF_NONE (warn | error | ignore)
# says what an empty result does.
set -euo pipefail
: "${RUNNER_TEMP:?}" "${GITHUB_OUTPUT:?}"
workspace=${GITHUB_WORKSPACE:-$PWD}
name=${KEEP_NAME:?name is empty}
# One file and one record path segment: a slash would make a directory of it.
name=${name//\//-}
case "${KEEP_IF_NONE:-warn}" in warn|error|ignore) ;; *)
  echo "::error::if-no-files-found must be warn, error or ignore, not '${KEEP_IF_NONE}'"; exit 1 ;;
esac

stage=$(mktemp -d "$RUNNER_TEMP/keep-evidence-XXXXXX")
root="$stage/root"
mkdir -p "$root"

shopt -s globstar dotglob nullglob
while IFS= read -r line || [ -n "$line" ]; do
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%"${line##*[![:space:]]}"}"
  [ -n "$line" ] || continue
  if [ "${line:0:1}" = '!' ]; then
    echo "::warning::keep-evidence takes no exclusions; skipped '$line'"
    continue
  fi
  case "$line" in
    "$RUNNER_TEMP"/*) base=$RUNNER_TEMP into="$root/_runner_temp" pat=${line#"$RUNNER_TEMP"/} ;;
    /*) base=/ into="$root/_abs" pat=${line#/} ;;
    *) base=$workspace into=$root pat=$line ;;
  esac
  pat=${pat%/}
  mkdir -p "$into"
  # IFS= : the matches are not word-split, so a space in a name survives.
  matches=()
  while IFS= read -r -d '' m; do matches+=("$m"); done < <(
    cd "$base" 2>/dev/null || exit 0
    IFS=
    for m in $pat; do [ -e "$m" ] && printf '%s\0' "$m"; done
  )
  for m in "${matches[@]}"; do
    # Never a staging tree, this one or an earlier step's (a `${{ runner.temp }}/**` line).
    case "${base%/}/$m" in "$RUNNER_TEMP"/keep-evidence-*) continue ;; esac
    (cd "$base" && cp -a --parents -- "$m" "$into/")
  done
done <<< "${KEEP_PATHS:-}"

files=$(find "$root" -type f | wc -l | tr -d ' ')
{
  echo "files=$files"
  echo "root=$root"
} >> "$GITHUB_OUTPUT"

if [ "$files" -eq 0 ]; then
  case "${KEEP_IF_NONE:-warn}" in
    error) echo "::error::keep-evidence: no files matched for '$name'"; exit 1 ;;
    warn) echo "::warning::keep-evidence: no files matched for '$name'; nothing kept" ;;
  esac
  exit 0
fi

tarball="$stage/$name.tar.gz"
# -1: traces and videos are compressed already; the logs are what shrink.
tar -C "$root" -cf - . | gzip -1 > "$tarball"
bytes=$(stat -c %s "$tarball")
{
  echo "tarball=$tarball"
  echo "bytes=$bytes"
} >> "$GITHUB_OUTPUT"
echo "keep-evidence: $files file(s) for '$name', $bytes bytes gzipped"
