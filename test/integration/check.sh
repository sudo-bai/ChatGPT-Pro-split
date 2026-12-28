#!/usr/bin/env bash
set -euo pipefail
export WEEKLY_TEST_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
export WEEKLY_TEST_BUN="$(command -v bun)"
repo="$(cd "${1:-$WEEKLY_TEST_DIR/../magpie}" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -f "$tmp/overlay.json"; rmdir "$tmp"' EXIT
node -e 'const [repo, plugin] = process.argv.slice(1)
  console.log(JSON.stringify({Replace:{[repo+"/internal/gateway/weekly_split_test.go"]:plugin+"/test/integration/weekly_test.go"}}))' "$repo" "$WEEKLY_TEST_DIR" >"$tmp/overlay.json"
cd "$repo"
go test -overlay="$tmp/overlay.json" ./internal/gateway -count=1 -run '^TestWeeklySplitPlugin$' -timeout 4m -v
