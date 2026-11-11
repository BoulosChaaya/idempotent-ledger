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
  OUT="${RUNS_DIR:-chaos-runs}/$RUN_ID"
  mkdir -p "$OUT"
  echo "run $RUN_ID → evidence in $OUT/"
}
# The game day runs one game across several commands, so it passes the run it
# started (KEEP_RUN_ID) instead of starting a new one each time.
if [ -n "${KEEP_RUN_ID:-}" ]; then
  RUN_ID=$KEEP_RUN_ID; OUT="${RUNS_DIR:-chaos-runs}/$RUN_ID"
else
  new_run
fi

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

# A fresh database and topic every run, so every counter means this run only.
fresh_stack() {
  log "fresh stack (docker compose down -v, then up)"
  docker compose --profile test --profile chaos down -v --remove-orphans >/dev/null 2>&1 || true
  if [ "${OBSERVE:-0}" = 1 ]; then
    # Tracing on for every service started from here (decision 0013), with
    # Jaeger up first so no early spans are dropped. Sampled: 50 workers
    # write hundreds of transfers a second, and tracing each one would load
    # the laptop and change what the scenario measures.
    export OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318
    export TRACE_SAMPLE_RATIO=${TRACE_SAMPLE_RATIO:-0.05}
    docker compose up -d jaeger
  fi
  docker compose up -d --wait --wait-timeout 240 redpanda api
  [ "${OBSERVE:-0}" = 1 ] && start_observability
  return 0
}

# OBSERVE=1 ./scripts/chaos/F13-relay-dies.sh : the same scenario, watched
# (metrics, dashboard, and traces of a sample of transfers).
# Off by default, so plain runs stay comparable with the Phase 4 evidence
# (Prometheus, Grafana and the monitor add CPU and memory on the laptop).
start_observability() {
  log "observability on: monitor, Prometheus, Grafana, operator page, Jaeger"
  docker compose up -d --wait --wait-timeout 180 monitor prometheus grafana dashboard
  echo "watch: operator page http://127.0.0.1:3002 · Grafana http://127.0.0.1:3001 (dashboard: Ledger pipeline) · Prometheus http://127.0.0.1:9090"
  echo "traces: Jaeger http://127.0.0.1:16686 (${TRACE_SAMPLE_RATIO} of transfers sampled)"
}

# Which alerts fired at any point while the load ran, read back from Prometheus
# (the ALERTS series it keeps for every pending/firing rule). Evidence for
# "the dashboards would have told you", saved next to the audit.
# No alert firing or pending, as Prometheus sees it. Used before the load
# starts, so the alert list a run reports starts from quiet (fix 3): the
# monitor is up ~30 s before the relays, so PartitionsUnowned is pending at
# startup and can fire just as they take their partitions (game day 1).
alerts_quiet() {
  [ "$(curl -sS --max-time 5 --get --data-urlencode 'query=count(ALERTS) or vector(0)' \
        http://127.0.0.1:9090/api/v1/query 2>/dev/null |
      node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).data.result[0].value[1])}catch{console.log("?")}})')" = 0 ]
}

wait_alerts_quiet() {
  [ "${OBSERVE:-0}" = 1 ] || return 0
  wait_until "no alerts firing or pending before the load" 120 alerts_quiet
}

observed_alerts() {
  [ "${OBSERVE:-0}" = 1 ] || return 0
  # From the load's start, which comes after wait_alerts_quiet: anything in
  # this list fired during the scenario, not during startup.
  local window=$(( $(date +%s) - ${LOAD_T0:-$(date +%s)} ))
  log "alerts that fired during the load (Prometheus)"
  curl -sS --get --data-urlencode "query=max by (alertname) (max_over_time(ALERTS{alertstate=\"firing\"}[${window}s]))" \
    http://127.0.0.1:9090/api/v1/query 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const r=JSON.parse(s).data.result.map(x=>x.metric.alertname).sort();console.log(r.length?r.join("\n"):"none")}catch{console.log("(Prometheus not reachable)")}})' |
    tee "$OUT/alerts-fired.txt"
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
  wait_alerts_quiet
  log "start load: ${WORKERS:-50} workers × ${DURATION_S:-60}s"
  docker compose --profile chaos run --rm \
    -e RUN_ID="$RUN_ID" -e WORKERS="${WORKERS:-50}" -e DURATION_S="${DURATION_S:-60}" \
    -e TIMEOUT_MS="${TIMEOUT_MS:-2000}" -e DUP_RETRY_PCT="${DUP_RETRY_PCT:-10}" \
    -e DUPES_IN_FLIGHT="${DUPES_IN_FLIGHT:-1}" -e ACCOUNTS="${ACCOUNTS:-20}" \
    -e FUNDING="${FUNDING:-10000000}" -e FIRST_ATTEMPT_TIMEOUT_MS="${FIRST_ATTEMPT_TIMEOUT_MS:-}" \
    -e PACE_MS="${PACE_MS:-0}" \
    load > "$OUT/load.log" 2>&1 &
  LOAD_PID=$!
  wait_until "load generator running" 120 grep -q "workers for" "$OUT/load.log"
  LOAD_T0=$(date +%s)
}

wait_load() {
  log "wait for load to finish"
  local rc=0; wait "$LOAD_PID" || rc=$?
  summarize_load "$rc"
}

# load.log → report.json and load-summary.txt; sets LOAD_RC for audit().
summarize_load() { # load exit code
  local rc=$1
  grep '^REPORT ' "$OUT/load.log" | sed 's/^REPORT //' > "$OUT/report.json" || true
  echo "load exit code: $rc (0 = no client-side errors)"
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(`  keys sent ${r.keys_sent}, final ${JSON.stringify(r.final)}, retries ${JSON.stringify(r.retries)}`);
    console.log(`  replays checked ${r.replays_checked}, replay mismatches ${r.replay_mismatch}, in-flight dupe mismatches ${r.dupes_in_flight_mismatch}, gave up ${r.gave_up}`);
    console.log(`  latency ms p50 ${r.latency_ms.p50} / p95 ${r.latency_ms.p95} / p99 ${r.latency_ms.p99} / max ${r.latency_ms.max} (numbers from this machine)`);
  ' "$OUT/report.json" 2>&1 | tee "$OUT/load-summary.txt" || echo "  (no report: load generator did not finish)"
  LOAD_RC=$rc
}

save_logs() {
  docker compose logs --no-color --timestamps relay-1 relay-2 relay-3 projector api \
    $([ "${OBSERVE:-0}" = 1 ] && echo monitor) > "$OUT/services.log" 2>&1 || true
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
  observed_alerts
  set -e
  if [[ "${LOAD_RC:-0}" != 0 ]]; then echo "LOAD CLIENT CHECKS FAILED (see $OUT/load.log)"; rc=1; fi
  echo
  echo "Evidence saved in $OUT/."
  # Exactly what to send, from the saved files, so nothing has to be picked
  # out of the scrolling output: the load summary or results table, the
  # alerts list when observed, then the audit block.
  local f files=()
  for f in load-summary.txt results.md alerts-fired.txt rounds.txt notes.txt audit.txt; do
    [ -s "$OUT/$f" ] && files+=("$OUT/$f")
  done
  echo "To send Claude, run this and send everything it prints:"
  echo "  cat ${files[*]}"
  return "$rc"
}
