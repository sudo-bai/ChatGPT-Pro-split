#!/usr/bin/env bash
set -euo pipefail
export WEEKLY_TEST_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
export WEEKLY_TEST_BUN="$(command -v bun)"
repo="$(cd "${1:-$WEEKLY_TEST_DIR/../magpie}" && pwd)"
export WEEKLY_TEST_EXE="$(realpath "${2:-$(command -v magpie)}")"
test -x "$WEEKLY_TEST_EXE"
tmp="$(mktemp -d)"
trap 'rm -f "$tmp/overlay.json" "$tmp/host.go"; rmdir "$tmp"' EXIT
# In a Go test os.Executable() is gateway.test. Give the real Bun host
# the matching Magpie CLI for its read-only gateway-key checks.
node --input-type=module - "$repo" "$WEEKLY_TEST_DIR" "$tmp" <<'JS' > "$tmp/overlay.json"
import {readFileSync, writeFileSync} from 'node:fs'
const [repo, plugin, tmp] = process.argv.slice(2)
const src = repo + '/internal/plugin/host.go'
const file = readFileSync(src, 'utf8')
const needle = 'out = append(out, "MAGPIE_EXE="+exe)'
if (!file.includes(needle)) throw new Error('Inspect hostEnv before testing this Magpie version.')
writeFileSync(tmp + '/host.go', file.replace(needle, 'exe = os.Getenv("WEEKLY_TEST_EXE"); ' + needle))
console.log(JSON.stringify({Replace:{
  [src]: tmp + '/host.go',
  [repo+'/internal/gateway/weekly_split_test.go']:plugin+'/test/integration/weekly_test.go',
  [repo+'/internal/gateway/native_separate_test.go']:plugin+'/test/integration/native_separate_test.go'
}}))
JS
cd "$repo"
go test -overlay="$tmp/overlay.json" ./internal/gateway -count=1 -run "${RUN:-^Test(WeeklySplitPlugin|NativeSeparateAccounts|DirectSplit)$}" -timeout 4m -v
