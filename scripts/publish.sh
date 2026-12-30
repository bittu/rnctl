#!/usr/bin/env sh
# Publishes every public workspace package, dependencies first. Safe to re-run:
# versions already on the registry are skipped. DRY_RUN=1 uploads nothing.
set -eu
cd "$(dirname "$0")/.."
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

pnpm -r --workspace-concurrency=1 exec sh -c '
  set -eu
  [ "$(node -p "require(\"./package.json\").private === true")" = true ] && exit 0
  spec=$(node -p "const p = require(\"./package.json\"); p.name + \"@\" + p.version")
  if [ "${DRY_RUN:-}" != 1 ] && [ -n "$(npm view "$spec" version 2>/dev/null)" ]; then
    echo "skip $spec (already published)"
    exit 0
  fi
  dir=$(mktemp -d "$1/XXXXXX")
  # pnpm pack turns workspace: ranges into real versions; npm publish handles trusted publishing.
  pnpm pack --pack-destination "$dir" >/dev/null
  npm publish "$dir"/*.tgz --access public ${DRY_RUN:+--dry-run}
' sh "$out"
