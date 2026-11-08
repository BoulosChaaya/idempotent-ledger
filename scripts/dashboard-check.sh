#!/usr/bin/env bash
# End-to-end check of the operator dashboard (CI, and the laptop):
#   dashboard up → the page renders the system's real state, read through
#   its own server from the ledger API and Prometheus, with its security
#   headers on and no internal address in what the browser receives.
# Assumes the stack, relays, projector and Prometheus are up
# (e2e-pipeline.sh and metrics-check.sh ran).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

URL=http://127.0.0.1:3002/
OUT=$(mktemp -d)
trap 'rm -rf "$OUT"' EXIT

check() { # description, command...
  local what=$1; shift
  if "$@"; then echo "ok: $what"; else echo "FAILED: $what"; return 1; fi
}

echo "== start dashboard"
docker compose up -d --wait --wait-timeout 180 dashboard
curl -sS --fail -D "$OUT/headers" -o "$OUT/page.html" "$URL"
# The visible text, tags stripped, for content checks.
node -e 'const s=require("fs").readFileSync(process.argv[1],"utf8").replace(/<script[\s\S]*?<\/script>/g,"").replace(/<[^>]+>/g," ").replace(/&[a-z#0-9]+;/g," ").replace(/\s+/g," ");process.stdout.write(s)' \
  "$OUT/page.html" > "$OUT/text"

echo "== security headers"
header() { grep -i "^$1:" "$OUT/headers"; }
check "CSP with a per-request nonce"       bash -c "grep -qiE \"^content-security-policy:.*script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'\" '$OUT/headers'"
check "no framework banner (X-Powered-By)" bash -c "! grep -qi '^x-powered-by:' '$OUT/headers'"
check "nosniff, no-referrer, no-store"     bash -c "grep -qi '^x-content-type-options: nosniff' '$OUT/headers' && grep -qi '^referrer-policy: no-referrer' '$OUT/headers' && grep -qi '^cache-control: no-store' '$OUT/headers'"
check "every script carries the nonce"     bash -c "! grep -oE '<script[^>]*>' '$OUT/page.html' | grep -qv nonce"
check "no internal addresses in the page"  bash -c "! grep -qE 'api:3000|prometheus:9090|LEDGER_API_URL|PROMETHEUS_URL' '$OUT/page.html'"

echo "== content (real data, through the dashboard's server)"
check "ledger sum is 0.00"                 grep -qE 'Ledger sum 0\.00 ' "$OUT/text"
check "no alerts firing"                   grep -qE 'Firing alerts 0 ' "$OUT/text"
check "12 / 12 partitions owned"           grep -q 'Partitions owned 12 / 12' "$OUT/text"
check "no source shows as unavailable"     bash -c "! grep -q 'unavailable' '$OUT/text'"
check "balances table has projected rows"  grep -q 'in sync' "$OUT/text"
check "recent transfers listed"            grep -qE 'Recent transfers Time \(UTC\) From To Amount Transfer id [0-9]{2}:[0-9]{2}:[0-9]{2}Z' "$OUT/text"
echo "DASHBOARD CHECK PASSED"
