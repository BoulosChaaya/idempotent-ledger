#!/usr/bin/env bash
# Shared helpers for chaos scenarios. Sourced by scripts/chaos/F*.sh.
# Everything runs through Docker Compose; the host needs only bash, docker and node.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."   # repo root

SCENARIO=${SCENARIO:?scenario script must set SCENARIO}

# One run = one RUN_ID (used in idempotency keys) and one evidence folder.
# Scripts with several phases (F01) call new_run again per phase.
new_run() { # [suffix]
  RUN_ID=$(echo "$SCENARIO" | tr -cd 'A-Za-z0-9')-$(date +%Y%m%d-%H%M%S)${1:+-$1}
  OUT="chaos-runs/$RUN_ID"
  mkdir -p "$OUT"
  echo "run $RUN_ID → evidence in $OUT/"
}
new_run

log()   { printf '\n\033[1m== %s\033[0m\n' "$*"; }
psql_q() { docker compose exec -T postgres psql -U postgres -d ledger -tAc "$1"; }
since() { echo $(( $(date +%s) - $1 )); }

wait_until() { # description, timeout seconds, command...
  local what=$1 timeout=$2; shift 2
  local t0; t0=$(date +%s)
  while (( $(since "$t0") < timeout )); do
    if "$@" >/dev/null 2>&1; then echo "ok: $what ($(since "$t0")s)"; return 0; fi
    sleep 1
  done
  echo "FAILED: $what (after ${timeout}s)"; return 1
}

# Rule 5 of the plan: write the prediction BEFORE breaking anything.
predict() {
  log "PREDICT before running"
  echo "Write down what you think will happen (send it to Claude, or put it in"
  echo "docs/chaos/$SCENARIO.md under 'Predicted') BEFORE continuing."
  if [[ "${SKIP_PREDICT:-0}" != 1 ]]; then read -r -p "Press Enter when it's written... " _; fi
}

# A fresh database and topic every run, so every counter means this run only.
fresh_stack() {
  log "fresh stack (docker compose down -v, then up)"
  docker compose --profile test --profile chaos down -v --remove-orphans >/dev/null 2>&1 || true
  docker compose up -d --wait --wait-timeout 240 redpanda api
}

# Run the next step N seconds after the load started (fault timing).
at() { # seconds
  local now; now=$(since "$LOAD_T0")
  (( $1 > now )) && sleep $(( $1 - now ))
  echo "-- t=$(since "$LOAD_T0")s"
}

start_pipeline() {
  log "start relays + projector"
  docker compose up -d relay-1 relay-2 relay-3 projector
  wait_until "12 partitions owned by 3 relays" 60 owners_are 12 3
}

owners_are() { # partitions relays
  [ "$(psql_q "SELECT COUNT(DISTINCT objid) || ' ' || COUNT(DISTINCT pid) FROM pg_locks
               WHERE locktype='advisory' AND granted AND objsubid=2 AND classid=734251")" = "$1 $2" ]
}

mark_baseline() {
  psql_q "SELECT deadlocks FROM pg_stat_database WHERE datname='ledger'" > "$OUT/deadlocks.before"
}

# A8: every 0.5 s, the most sessions holding any one partition lock. Must stay ≤ 1.
start_sampler() {
  ( max=0
    while [ ! -f "$OUT/sampler.stop" ]; do
      n=$(psql_q "SELECT COALESCE(MAX(c),0) FROM (SELECT COUNT(*) c FROM pg_locks
                  WHERE locktype='advisory' AND granted AND objsubid=2 AND classid=734251 GROUP BY objid) x" 2>/dev/null || echo 0)
      (( n > max )) && max=$n
      echo "$max" > "$OUT/sampler.max"
      sleep 0.5
    done ) &
  SAMPLER_PID=$!
}
stop_sampler() { touch "$OUT/sampler.stop"; wait "${SAMPLER_PID:-}" 2>/dev/null || true; }

# Load in the background; the scenario injects its fault while it runs.
# Extra env (WORKERS, DURATION_S, TIMEOUT_MS, DUPES_IN_FLIGHT…) passes through.
start_load() {
  log "start load: ${WORKERS:-50} workers × ${DURATION_S:-60}s"
  docker compose --profile chaos run --rm \
    -e RUN_ID="$RUN_ID" -e WORKERS="${WORKERS:-50}" -e DURATION_S="${DURATION_S:-60}" \
    -e TIMEOUT_MS="${TIMEOUT_MS:-2000}" -e DUP_RETRY_PCT="${DUP_RETRY_PCT:-10}" \
    -e DUPES_IN_FLIGHT="${DUPES_IN_FLIGHT:-1}" -e ACCOUNTS="${ACCOUNTS:-20}" \
    -e FUNDING="${FUNDING:-10000000}" -e FIRST_ATTEMPT_TIMEOUT_MS="${FIRST_ATTEMPT_TIMEOUT_MS:-}" \
    load > "$OUT/load.log" 2>&1 &
  LOAD_PID=$!
  wait_until "load generator running" 120 grep -q "workers for" "$OUT/load.log"
  LOAD_T0=$(date +%s)
}

wait_load() {
  log "wait for load to finish"
  local rc=0; wait "$LOAD_PID" || rc=$?
  grep '^REPORT ' "$OUT/load.log" | sed 's/^REPORT //' > "$OUT/report.json" || true
  echo "load exit code: $rc (0 = no client-side errors)"
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(`  keys sent ${r.keys_sent}, final ${JSON.stringify(r.final)}, retries ${JSON.stringify(r.retries)}`);
    console.log(`  replays checked ${r.replays_checked}, replay mismatches ${r.replay_mismatch}, in-flight dupe mismatches ${r.dupes_in_flight_mismatch}, gave up ${r.gave_up}`);
    console.log(`  latency ms p50 ${r.latency_ms.p50} / p95 ${r.latency_ms.p95} / p99 ${r.latency_ms.p99} / max ${r.latency_ms.max} (laptop numbers)`);
  ' "$OUT/report.json" || echo "  (no report: load generator did not finish)"
  LOAD_RC=$rc
}

save_logs() {
  docker compose logs --no-color --timestamps relay-1 relay-2 relay-3 projector api > "$OUT/services.log" 2>&1 || true
}

# Runs every audit and prints a verdict. Exit code 0 only if all pass.
audit() {
  log "audit (docs/design.md §7)"
  stop_sampler
  save_logs
  # set +e around the pipe: under errexit+pipefail a failing audit would end the
  # script here, before its exit code is captured.
  set +e
  ./scripts/chaos/audit.sh "$RUN_ID" "$OUT" | tee "$OUT/audit.txt"
  local rc=${PIPESTATUS[0]}
  set -e
  if [[ "${LOAD_RC:-0}" != 0 ]]; then echo "LOAD CLIENT CHECKS FAILED (see $OUT/load.log)"; rc=1; fi
  echo
  echo "Evidence saved in $OUT/ (load.log, report.json, audit.txt, services.log)."
  echo "Send Claude: your prediction, this audit output, and the load summary above."
  return "$rc"
}
