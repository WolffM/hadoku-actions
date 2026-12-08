#!/usr/bin/env bash
# The one thing keep-floors.mjs takes on trust, proven against the REAL pnpm:
# after an update moved a `^` floor, putting the old floor back and relocking
# keeps the NEW resolution under the OLD specifier. If pnpm ever re-resolved to
# the floor here, every kept floor would silently undo its own bump.
#
# A public package stands in for @wolffm/* behind an npm: alias, so this needs
# no registry token. Measured first on a real watchparty bump with pnpm
# 11.5.0: specifier ^0.1.341, version 0.1.343.
set -euo pipefail

root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
store=$(mktemp -d)
trap 'rm -rf "$work" "$store"' EXIT
cd "$work"
git init -q .
pnpm() { command pnpm --config.store-dir="$store" "$@"; }

# A lockfile on 7.5.0 under a `^7.5.0` floor: resolve the exact pin, then widen it.
mkdir -p packages/lib
printf '{ "name": "floors-selftest", "private": true }\n' > package.json
printf 'packages:\n  - packages/*\n' > pnpm-workspace.yaml
cat > packages/lib/package.json <<'JSON'
{
  "name": "@wolffm/floors-lib",
  "version": "1.0.0",
  "dependencies": {
    "@wolffm/demo": "npm:semver@7.5.0"
  }
}
JSON
pnpm install --lockfile-only > /dev/null
sed -i 's/npm:semver@7.5.0/npm:semver@^7.5.0/' packages/lib/package.json
pnpm install --lockfile-only > /dev/null
git add -A
before=$(cat packages/lib/package.json)

node "$root/update-wolffm/keep-floors.mjs" snapshot "$store/snap.json"
pnpm update -r --lockfile-only '@wolffm/demo@npm:semver@7.6.0' > /dev/null
grep -q '"npm:semver@^7.6.0"' packages/lib/package.json \
  || { echo "::error::the update did not move the floor; this case no longer tests anything"; cat packages/lib/package.json; exit 1; }

kept=$(node "$root/update-wolffm/keep-floors.mjs" restore "$store/snap.json")
[ "$kept" = 1 ] || { echo "::error::restore put back $kept ranges, expected 1"; exit 1; }
[ "$(cat packages/lib/package.json)" = "$before" ] \
  || { echo "::error::the manifest is not byte-identical to what it was"; git diff; exit 1; }
pnpm install --lockfile-only > /dev/null

got=$(node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { importers } from "'"$root"'/update-wolffm/lockfile.mjs";
  const e = importers(readFileSync("pnpm-lock.yaml", "utf8")).get("packages/lib").get("dependencies/@wolffm/demo");
  console.log(`${e.specifier} ${e.version}`);
')
[ "$got" = 'npm:semver@^7.5.0 7.6.0' ] \
  || { echo "::error::after the relock the lockfile reads '$got', expected 'npm:semver@^7.5.0 7.6.0'"; exit 1; }
git diff --quiet -- '*package.json' \
  || { echo "::error::a manifest changed"; git diff -- '*package.json'; exit 1; }
git diff --quiet -- pnpm-lock.yaml \
  && { echo "::error::the lockfile did not move: nothing was bumped"; exit 1; }
echo "ok   the floor stays (^7.5.0) and the lockfile carries the bump (7.6.0), on pnpm $(command pnpm --version)"
