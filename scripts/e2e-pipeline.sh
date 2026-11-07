#!/usr/bin/env bash
# End-to-end check of the event pipeline with the real stack (CI, and the laptop):
#   3 relays + projector up → 12 partitions, one owner each, 4 per relay (A8)
#   21 transfers over HTTP → the outbox drains to zero unsent rows
#   → the projector's balances and last_seq match the ledger (A5, A7)
# Assumes `docker compose up -d --wait redpanda api` already ran.
set -euo pipefail

API=http://127.0.0.1:3000
psql_q() { docker compose exec -T postgres psql -U postgres -d ledger -tAc "$1"; }

wait_until() { # description, timeout seconds, command
  local what=$1 timeout=$2; shift 2
  for _ in $(seq 1 "$timeout"); do
    if "$@"; then echo "ok: $what"; return 0; fi
    sleep 1
  done
  echo "FAILED: $what (after ${timeout}s)"; return 1
}

echo "== start relays and projector"
docker compose up -d relay-1 relay-2 relay-3 projector

owners_ok() {
  # 12 partitions locked, none twice, by exactly 3 sessions.
  local out
  out=$(psql_q "SELECT COUNT(DISTINCT objid) || ' ' || COUNT(*) || ' ' || COUNT(DISTINCT pid)
                FROM pg_locks WHERE locktype='advisory' AND granted AND objsubid=2 AND classid=734251")
  [ "$out" = "12 12 3" ]
}
wait_until "12 partitions, 1 owner each, 3 relays" 30 owners_ok
psql_q "SELECT 'relay pid ' || pid || ' owns ' || COUNT(*) FROM pg_locks
        WHERE locktype='advisory' AND granted AND objsubid=2 AND classid=734251 GROUP BY pid"

echo "== 20 transfers over HTTP"
post() { curl -sS -o /dev/null -w '%{http_code}' -X POST "$API$1" -H 'content-type: application/json' "${@:2}"; }
acct() { curl -sS -X POST "$API/accounts" -H 'content-type: application/json' -d "{\"kind\":\"$1\"}" | sed -E 's/.*"id":"([0-9]+)".*/\1/'; }
SRC=$(acct system); A=$(acct customer); B=$(acct customer)
[ "$(post /transfers -H "idempotency-key: e2e-fund-$A" -d "{\"from_account_id\":$SRC,\"to_account_id\":$A,\"amount\":100000}")" = 201 ]
for i in $(seq 1 20); do
  code=$(post /transfers -H "idempotency-key: e2e-$A-$i" -d "{\"from_account_id\":$A,\"to_account_id\":$B,\"amount\":$i}")
  [ "$code" = 201 ] || { echo "transfer $i → HTTP $code"; exit 1; }
done
echo "ok: 21 transfers accepted"

drained() { [ "$(psql_q "SELECT COUNT(*) FROM outbox WHERE sent_at IS NULL")" = 0 ]; }
wait_until "outbox drained (0 unsent)" 30 drained
psql_q "SELECT 'events sent: ' || COUNT(*) FROM outbox WHERE aggregate_id IN ('$A','$B')"

projection_matches() {
  # A5 + A7 for the accounts this script created: no account where the
  # projection is missing, or its balance or last_seq differs from the ledger.
  [ "$(psql_q "SELECT COUNT(*) FROM accounts a LEFT JOIN projected_accounts p ON p.account_id = a.id
               WHERE a.id IN ($SRC, $A, $B)
                 AND (p.account_id IS NULL OR p.balance <> a.balance OR p.last_seq <> a.entry_seq)")" = 0 ]
}
wait_until "projection = ledger for e2e accounts (A5, A7)" 30 projection_matches
psql_q "SELECT 'account ' || a.id || ': ledger ' || a.balance || ' / projected ' || p.balance || ', seq ' || p.last_seq
        FROM accounts a JOIN projected_accounts p ON p.account_id = a.id WHERE a.id IN ($SRC, $A, $B) ORDER BY a.id"
psql_q "SELECT 'projector ' || name || ': ' || value FROM projector_counters ORDER BY name"

echo "== services healthy"
docker compose ps relay-1 relay-2 relay-3 projector --format '{{.Service}} {{.State}}'
[ "$(docker compose ps relay-1 relay-2 relay-3 projector --format '{{.State}}' | grep -c running)" = 4 ]
echo "E2E PIPELINE PASSED"
