#!/usr/bin/env bash
# Audits A1–A8 from docs/design.md §7 against the running stack.
# Usage: scripts/chaos/audit.sh RUN_ID OUT_DIR   (OUT_DIR holds report.json etc.)
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
RUN_ID=$1; OUT=$2
psql_q() { docker compose exec -T postgres psql -U postgres -d ledger -tAc "$1"; }

fails=0
check() { # id, description, expected, actual
  if [ "$3" = "$4" ]; then printf '  PASS  %-4s %s (= %s)\n' "$1" "$2" "$4"
  else printf '  FAIL  %-4s %s: expected %s, got %s\n' "$1" "$2" "$3" "$4"; fails=$((fails+1)); fi
}

# Let the pipeline finish delivering before judging it: outbox empty and the
# projection caught up with the ledger, or 120 s, whichever comes first.
echo "  waiting for outbox to drain and projection to catch up (max ${AUDIT_WAIT_S:-120}s)..."
for _ in $(seq 1 "${AUDIT_WAIT_S:-120}"); do
  pending=$(psql_q "SELECT (SELECT COUNT(*) FROM outbox WHERE sent_at IS NULL)
                         + (SELECT COUNT(*) FROM accounts a LEFT JOIN projected_accounts p ON p.account_id = a.id
                            WHERE p.account_id IS NULL OR p.last_seq <> a.entry_seq)")
  [ "$pending" = 0 ] && break
  sleep 1
done

expected_201=$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(r.final["201"]??0)}catch{console.log("no-report")}' "$OUT/report.json")
accounts=$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(r.config.ACCOUNTS)}catch{console.log("no-report")}' "$OUT/report.json")

check A1 "sum of all entries" 0 "$(psql_q "SELECT COALESCE(SUM(amount),0) FROM entries")"
check A2 "transfers without exactly 2 entries summing to 0" 0 "$(psql_q "SELECT COUNT(*) FROM (SELECT t.id FROM transfers t LEFT JOIN entries e ON e.transfer_id=t.id GROUP BY t.id HAVING COUNT(e.id)<>2 OR COALESCE(SUM(e.amount),0)<>0) x")"
check A3 "transfers applied for this run's keys = keys the client saw 201 for" "$expected_201" "$(psql_q "SELECT COUNT(*) FROM transfers WHERE idempotency_key LIKE '${RUN_ID}-t-%'")"
check A3b "funding transfers (one per account)" "$accounts" "$(psql_q "SELECT COUNT(*) FROM transfers WHERE idempotency_key LIKE '${RUN_ID}-fund-%'")"
check I3 "transfers whose key didn't record 201" 0 "$(psql_q "SELECT COUNT(*) FROM transfers t LEFT JOIN idempotency_keys k ON k.key=t.idempotency_key WHERE k.key IS NULL OR k.status_code<>201")"
check A4 "cached balance ≠ sum of entries, or customer < 0" 0 "$(psql_q "SELECT COUNT(*) FROM (SELECT a.id FROM accounts a LEFT JOIN entries e ON e.account_id=a.id GROUP BY a.id,a.balance,a.kind HAVING a.balance<>COALESCE(SUM(e.amount),0) OR (a.kind='customer' AND a.balance<0)) x")"
check A5 "accounts where projection last_seq ≠ ledger entry_seq" 0 "$(psql_q "SELECT COUNT(*) FROM accounts a LEFT JOIN projected_accounts p ON p.account_id=a.id WHERE p.account_id IS NULL OR p.last_seq<>a.entry_seq")"
check A5b "entries applied by the projector (= entries in ledger)" "$(psql_q "SELECT COUNT(*) FROM entries")" "$(psql_q "SELECT COUNT(*) FROM applied_events")"
check A6 "deadlocks during the run" 0 "$(( $(psql_q "SELECT deadlocks FROM pg_stat_database WHERE datname='ledger'") - $(cat "$OUT/deadlocks.before" 2>/dev/null || echo 0) ))"
check A7 "accounts where projected balance ≠ ledger balance" 0 "$(psql_q "SELECT COUNT(*) FROM accounts a LEFT JOIN projected_accounts p ON p.account_id=a.id WHERE p.account_id IS NULL OR p.balance<>a.balance")"
check A8 "max sessions holding one partition at any sample" 1 "$(cat "$OUT/sampler.max" 2>/dev/null || echo 'not-sampled')"
check OB "outbox rows never sent" 0 "$(psql_q "SELECT COUNT(*) FROM outbox WHERE sent_at IS NULL")"
check BM "projector balance_mismatch" 0 "$(psql_q "SELECT value FROM projector_counters WHERE name='balance_mismatch'")"
check RJ "projector rejects" 0 "$(psql_q "SELECT value FROM projector_counters WHERE name='rejected'")"

echo
echo "  evidence (not pass/fail):"
psql_q "SELECT '    projector ' || name || ': ' || value FROM projector_counters WHERE name IN ('applied','duplicate','early') ORDER BY name"
psql_q "SELECT '    transfers total: ' || COUNT(*) FROM transfers"
psql_q "SELECT '    events sent: ' || COUNT(*) FROM outbox"
# Outbox lag: commit → marked sent by a relay. Shows NOTIFY vs polling (F10)
# and how long outages held events back (F7, F9, F13, F16). Laptop numbers.
psql_q "SELECT '    outbox lag ms: p50 ' || ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ms))
               || ' / p95 ' || ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY ms))
               || ' / max ' || ROUND(MAX(ms))
        FROM (SELECT EXTRACT(EPOCH FROM (sent_at - created_at)) * 1000 AS ms FROM outbox WHERE sent_at IS NOT NULL) x"

echo
if [ "$fails" = 0 ]; then echo "AUDIT PASSED"; else echo "AUDIT FAILED: $fails check(s)"; fi
exit $(( fails > 0 ))
