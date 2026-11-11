#!/usr/bin/env bash
# Plays the game day unattended, rounds 1-6, and records what each signal did
# and when: which alerts fired and how many seconds after the break, how long
# takeovers took, what the relays logged, what Jaeger holds. CI runs it so the
# guide's "what to expect" (docs/gameday/) is checked against a real run, and
# so the script itself keeps working.
#
#   ./scripts/gameday/smoke.sh            all six rounds
#   ROUNDS="1" ./scripts/gameday/smoke.sh one round
#   HOLD_S=120                            how long rounds 3, 4 and 5 keep their fault in:
#                                         their slowest alerts need ~95 s (ProjectionLagging,
#                                         TransfersRetryable)
#   HOLD_SHORT_S=45                       rounds 1, 2 and 6: nothing there takes over ~30 s
#
# Results: gameday-runs/<run>/smoke.txt, plus the usual audit evidence.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

ROUNDS=${ROUNDS:-"1 2 3 4 5 6"}
HOLD_S=${HOLD_S:-120}
HOLD_SHORT_S=${HOLD_SHORT_S:-45}
G=./scripts/gameday/gameday.sh
PROM=http://127.0.0.1:9090
JAEGER=http://127.0.0.1:16686

$G up
# shellcheck disable=SC1091
source gameday-runs/.state
OUT=gameday-runs/$GAME_RUN_ID
REPORT=$OUT/smoke.txt
say() { echo "$*" | tee -a "$REPORT"; }
psql_q() { docker compose exec -T postgres psql -U postgres -d ledger -tAc "$1"; }
since() { echo $(( $(date +%s) - $1 )); }

$G wait-green 300

firing_names() {
  curl -sS --max-time 5 "$PROM/api/v1/alerts" 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        for (const a of JSON.parse(s).data.alerts.filter((a) => a.state === "firing")) {
          const l = a.labels; console.log(`${l.alertname}${l.source || l.instance ? "(" + (l.source || l.instance) + ")" : ""}`);
        }
      } catch {}
    });' | sort -u
}

prom_value() { # PromQL → one number (or "none")
  curl -sS --max-time 5 --get --data-urlencode "query=$1" "$PROM/api/v1/query" 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const r=JSON.parse(s).data.result;console.log(r.length?Math.round(Number(r[0].value[1])*10)/10:"none")}catch{console.log("none")}})'
}

owners() {
  psql_q "SELECT COUNT(DISTINCT objid) || '/' || COUNT(DISTINCT pid) FROM pg_locks
          WHERE locktype='advisory' AND granted AND objsubid=2 AND classid=734251"
}

# Every 2 s for $1 seconds: alerts as they start and stop firing, and the
# partitions/relays count when it changes, each with seconds since $2.
watch_signals() { # seconds, t0
  local until=$(( $(date +%s) + $1 )) t0=$2 prev_alerts="" prev_owners="" a o
  while (( $(date +%s) < until )); do
    a=$(firing_names)
    comm -13 <(echo "$prev_alerts") <(echo "$a") | sed '/^$/d' | while read -r x; do say "    +$(since "$t0")s  alert firing: $x"; done
    comm -23 <(echo "$prev_alerts") <(echo "$a") | sed '/^$/d' | while read -r x; do say "    +$(since "$t0")s  alert resolved: $x"; done
    prev_alerts=$a
    o=$(owners 2>/dev/null || echo "?")
    [ "$o" != "$prev_owners" ] && say "    +$(since "$t0")s  partitions owned / relays: $o"
    prev_owners=$o
    sleep 2
  done
}

# How many transfer traces in Jaeger, from $1 to now, have a failed relay send span.
jaeger_error_traces() { # epoch seconds, [service]
  local from to svc=${2:-ledger-relay}
  from=$(date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ); to=$(date -u -d "@$(( $(date +%s) + 5 ))" +%Y-%m-%dT%H:%M:%SZ)
  curl -sS --max-time 10 --get "$JAEGER/api/v3/traces" \
    --data-urlencode "query.serviceName=$svc" \
    --data-urlencode 'query.attributes={"error":"true"}' \
    --data-urlencode "query.startTimeMin=$from" --data-urlencode "query.startTimeMax=$to" \
    --data-urlencode "query.searchDepth=100" 2>/dev/null | node -e '
      let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
        try {
          const spans = (JSON.parse(s).result?.resourceSpans ?? []).flatMap((r) => (r.scopeSpans ?? []).flatMap((x) => x.spans ?? []));
          const bad = spans.filter((sp) => sp.status?.code === 2 || sp.status?.code === "STATUS_CODE_ERROR");
          const names = [...new Set(bad.map((sp) => sp.name))].join(", ");
          const msg = bad[0]?.status?.message ?? "";
          console.log(`${new Set(bad.map((sp) => sp.traceId)).size} traces, ${bad.length} error spans (${names})${msg ? "; first: " + msg.slice(0, 160) : ""}`);
        } catch { console.log("0 traces (none found)"); }
      });'
}

# The first log line of an event since $2, trimmed, as an example for the guide.
relay_log_sample() { # event, since
  docker compose logs --no-color --since "$2" relay-1 relay-2 relay-3 2>/dev/null | grep "\"event\":\"$1\"" | head -1 | cut -c1-300 || true
}

# The operator page's tiles as "label = value", read from its HTML.
operator_tiles() {
  curl -sS --max-time 10 http://127.0.0.1:3002 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const re = /<div class="label">([^<]*)<\/div><div class="value">([^<]*)<\/div>/g;
      const out = []; let m;
      while ((m = re.exec(s))) out.push(`${m[1]} = ${m[2]}`);
      console.log(out.length ? out.join("; ") : "(page not readable)");
    });'
}

pg_rows() { # SQL → rows, indented, into the report
  psql_q "$1" 2>&1 | sed 's/^/    /' | tee -a "$REPORT"
}

projector_counter() { psql_q "SELECT COALESCE((SELECT value FROM projector_counters WHERE name = '$1'), 0)"; }

relay_log_count() { # event, since (docker logs --since accepts epoch seconds)
  docker compose logs --no-color --since "$2" relay-1 relay-2 relay-3 2>/dev/null | grep -c "\"event\":\"$1\"" || true
}

for r in $ROUNDS; do
  say ""
  say "== round $r"
  $G break "$r" | tail -1
  T0=$(date +%s)
  case $r in 1|2|6) HOLD=$HOLD_SHORT_S ;; *) HOLD=$HOLD_S ;; esac
  case $r in
    1) say "  broken: docker compose kill relay-2; watching ${HOLD}s"
       watch_signals "$HOLD" "$T0"
       say "  relay log lines since the break: ownership $(relay_log_count ownership "$T0")"
       say "  example: $(relay_log_sample ownership "$T0")"
       FIX="docker compose start relay-2" ;;
    2) say "  broken: docker compose pause relay-2; watching ${HOLD}s"
       watch_signals "$HOLD" "$T0"
       say "  oldest unsent row, max during the round: $(prom_value "max_over_time(max(ledger_outbox_oldest_unsent_age_seconds)[$(since "$T0")s:5s])")s"
       say "  relays live (membership locks), min during the round: $(prom_value "min_over_time(ledger_relays_live[$(since "$T0")s:5s])")"
       say "  postgres log, idle-session timeouts since the break: $(docker compose logs --no-color --since "$T0" postgres 2>/dev/null | grep -c 'idle-session timeout' || true)"
       say "  example: $(docker compose logs --no-color --since "$T0" postgres 2>/dev/null | grep 'idle-session timeout' | head -1 | cut -c1-300 || true)"
       FIX="docker compose unpause relay-2" ;;
    3) say "  broken: docker compose stop redpanda; watching ${HOLD}s"
       watch_signals "$HOLD" "$T0"
       say "  relay publish_failed log lines during the outage: $(relay_log_count publish_failed "$T0")"
       say "  example: $(relay_log_sample publish_failed "$T0")"
       say "  projector log lines during the outage: $(docker compose logs --no-color --since "$T0" projector 2>/dev/null | wc -l)"
       # Fix 1: the Kafka client logs one JSON line per message, never the
       # built-in logger's multi-line "{ message: '...', fac: ... }" blocks.
       n_multiline=$(docker compose logs --no-color --no-log-prefix --since "$T0" relay-1 relay-2 relay-3 projector monitor 2>/dev/null | grep -c "^ *message: '" || true)
       say "  Kafka client lines during the outage, one-line JSON / old multi-line blocks: $(docker compose logs --no-color --since "$T0" relay-1 relay-2 relay-3 projector monitor 2>/dev/null | grep -c '"event":"kafka_client"' || true) / $n_multiline"
       if [ "$n_multiline" -gt 0 ]; then say "FAILED: the Kafka client still writes multi-line log blocks"; exit 1; fi
       say "  projector log, first 12 lines of the outage:"
       docker compose logs --no-color --since "$T0" projector 2>/dev/null | head -12 | cut -c1-200 | sed 's/^/    /' | tee -a "$REPORT" || true
       say "  outbox unsent at the end of the outage: $(psql_q "SELECT COUNT(*) FROM outbox WHERE sent_at IS NULL")"
       say "  API outcomes during the outage (rate/s): created $(prom_value "sum(rate(ledger_transfer_requests_total{outcome=\"created\",replayed=\"false\"}[1m]))"), retryable $(prom_value "sum(rate(ledger_transfer_requests_total{outcome=\"retryable\"}[1m])) or vector(0)")"
       FIX="docker compose start redpanda" ;;
    4) say "  broken: docker compose stop projector; watching ${HOLD}s"
       DUP0=$(projector_counter duplicate)
       # Fix 12: the break time is taken before the stop, so the projector's
       # shutdown line falls inside --since "$(gameday.sh since)".
       n_shutdown=$(docker compose logs --no-color --since "$($G since)" projector 2>/dev/null | grep -c '"event":"shutdown"' || true)
       say "  projector shutdown line since the break: $n_shutdown"
       if [ "$n_shutdown" -lt 1 ]; then say "FAILED: the projector's shutdown line is outside --since the break"; exit 1; fi
       say "  projector's last log lines:"
       docker compose logs --no-color --tail 3 projector 2>/dev/null | cut -c1-200 | sed 's/^/    /' | tee -a "$REPORT" || true
       watch_signals "$HOLD" "$T0"
       say "  Kafka lag (messages not consumed) at the end: $(prom_value 'sum(ledger_projector_kafka_lag_messages)')"
       say "  projection lag (entries) at the end: $(prom_value 'ledger_projection_lag_entries')"
       say "  outbox unsent at the end: $(psql_q "SELECT COUNT(*) FROM outbox WHERE sent_at IS NULL")"
       say "  events published per second (all relays, 1m): $(prom_value 'sum(rate(relay_events_published_total[1m]))')"
       say "  operator page: $(operator_tiles)"
       FIX="docker compose start projector" ;;
    5) say "  broken: an open transaction holds a row lock on one load account; watching ${HOLD}s"
       LOADLINE0=$(docker logs --tail 20 ledger-gameday-load 2>&1 | grep 'sent ' | tail -1)
       watch_signals "$HOLD" "$T0"
       say "  load progress at the break: ${LOADLINE0#*: }"
       say "  load progress now:          $(docker logs --tail 20 ledger-gameday-load 2>&1 | grep 'sent ' | tail -1 | sed 's/^[^:]*: //')"
       say "  API outcomes (rate/s, 1m): created $(prom_value 'sum(rate(ledger_transfer_requests_total{outcome="created",replayed="false"}[1m])) or vector(0)'), retryable $(prom_value 'sum(rate(ledger_transfer_requests_total{outcome="retryable"}[1m])) or vector(0)')"
       say "  POST /transfers p50 / p99 (1m): $(prom_value 'histogram_quantile(0.5, sum by (le) (rate(http_request_duration_seconds_bucket{route="/transfers"}[1m])))') / $(prom_value 'histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket{route="/transfers"}[1m])))') s"
       say "  DB pool during the round, max waiting / max total: $(prom_value "max_over_time(db_pool_connections{state=\"waiting\"}[$(since "$T0")s:5s])") / $(prom_value "max_over_time(db_pool_connections{state=\"total\"}[$(since "$T0")s:5s])")"
       say "  5xx by route (rate/s, 1m): $(prom_value 'sum(rate(http_request_duration_seconds_count{status_code=~"5.."}[1m])) or vector(0)')"
       say "  pg_stat_activity in ledger (state | wait type | application | sessions | longest transaction):"
       pg_rows "SELECT COALESCE(state,'-') || ' | ' || COALESCE(wait_event_type,'-') || ' | ' || application_name || ' | ' || COUNT(*) || ' | ' || COALESCE(date_trunc('second', MAX(now() - xact_start))::text, '-')
                FROM pg_stat_activity WHERE datname = 'ledger' AND pid <> pg_backend_pid() GROUP BY state, wait_event_type, application_name ORDER BY 1"
       say "  sessions blocked by another session: $(psql_q "SELECT COUNT(*) FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0")"
       say "  the blocker (pid | application | state | open for | query):"
       pg_rows "SELECT pid || ' | ' || application_name || ' | ' || state || ' | ' || date_trunc('second', now() - xact_start) || ' | ' || left(query, 80)
                FROM pg_stat_activity WHERE datname = 'ledger' AND state = 'idle in transaction' AND now() - xact_start > interval '10 seconds'"
       say "  postgres log, statement timeouts since the break: $(docker compose logs --no-color --since "$T0" postgres 2>/dev/null | grep -c 'statement timeout' || true)"
       say "  example: $(docker compose logs --no-color --since "$T0" postgres 2>/dev/null | grep -m1 'statement timeout' | cut -c1-250 || true)"
       say "  api log lines since the break: $(docker compose logs --no-color --since "$T0" api 2>/dev/null | wc -l)"
       say "  Jaeger, API traces with an error span since the break: $(jaeger_error_traces "$T0" ledger-api)"
       say "  operator page: $(operator_tiles)"
       FIX="docker compose exec -T postgres psql -U postgres -d ledger -tAc \"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'ledger' AND state = 'idle in transaction' AND now() - xact_start > interval '10 seconds'\"" ;;
    6) say "  broken: docker compose stop monitor; watching ${HOLD}s"
       watch_signals "$HOLD" "$T0"
       say "  ledger_* series Prometheus has now: $(prom_value 'count({__name__=~"ledger_.*"}) or vector(0)')"
       say "  monitor_source_up series now: $(prom_value 'count(monitor_source_up) or vector(0)')"
       say "  operator page: $(operator_tiles)"
       FIX="docker compose start monitor" ;;
  esac
  case $r in 1|2) svc=relay-2 ;; 3) svc=redpanda ;; 4) svc=projector ;; 5) svc=postgres ;; 6) svc=monitor ;; esac
  say "  docker compose ps -a $svc: $(docker compose ps -a --format '{{.Status}}' "$svc" 2>/dev/null)"
  say "  fix: $FIX"
  F0=$(date +%s)
  eval "$FIX" >/dev/null 2>&1
  watch_signals 30 "$F0"
  if $G wait-green 300 > "$OUT/round-$r-green.txt" 2>&1; then
    say "  green again $(since "$F0")s after the fix"
    sleep 6   # one watcher interval, so the round's watcher records its line before the next break
  else
    say "  NOT green 300s after the fix:"; tail -12 "$OUT/round-$r-green.txt" | tee -a "$REPORT"
    # Evidence before the job tears the stack down: every service's log in
    # the run folder (uploaded), and the monitor's last lines in the CI log.
    docker compose logs --no-color --timestamps > "$OUT/services.log" 2>&1 || true
    say "  monitor, last 40 log lines:"
    docker compose logs --no-color --tail 40 monitor 2>&1 | cut -c1-250 | tee -a "$REPORT" || true
    exit 1
  fi
  if [ "$r" = 2 ]; then
    say "  relay-2 after unpause: session_error $(relay_log_count session_error "$F0"), session_lost $(relay_log_count session_lost "$F0"), session_open $(relay_log_count session_open "$F0")"
    say "  example: $(relay_log_sample session_lost "$F0")"
  fi
  if [ "$r" = 4 ]; then
    say "  projector duplicates counted while catching up: $(( $(projector_counter duplicate) - DUP0 ))"
    say "  projector log after start:"
    docker compose logs --no-color --since "$F0" projector 2>/dev/null | head -5 | cut -c1-200 | sed 's/^/    /' | tee -a "$REPORT" || true
  fi
  if [ "$r" = 5 ]; then
    say "  load progress after green: $(docker logs --tail 20 ledger-gameday-load 2>&1 | grep 'sent ' | tail -1 | sed 's/^[^:]*: //')"
  fi
  if [ "$r" = 3 ]; then say "  Jaeger, relay traces with an error span since the break: $(jaeger_error_traces "$T0")"; fi
  if [ "$r" = 2 ] || [ "$r" = 3 ]; then
    say "  gameday.sh slowest:"; $G slowest | tail -n +2 | tee -a "$REPORT"
    id=$($G slowest 1 | grep -o '/trace/[0-9a-f]*' | head -1 | cut -d/ -f3)
    if [ -n "$id" ]; then
      say "  that trace in Jaeger: $(curl -sS --max-time 10 "$JAEGER/api/v3/traces/$id" 2>/dev/null | node -e '
        let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
          try {
            const spans = (JSON.parse(s).result?.resourceSpans ?? []).flatMap((r) => (r.scopeSpans ?? []).flatMap((x) => x.spans ?? []));
            const t = spans.map((sp) => [Number(sp.startTimeUnixNano) / 1e9, Number(sp.endTimeUnixNano) / 1e9]);
            const dur = Math.max(...t.map((x) => x[1])) - Math.min(...t.map((x) => x[0]));
            console.log(`${spans.length} spans over ${dur.toFixed(1)} s: ${[...new Set(spans.map((sp) => sp.name))].join(", ")}`);
          } catch { console.log("not found"); }
        });')"
    fi
  fi
done

say ""
say "== rounds.txt, written by the round watchers"
cat "$OUT/rounds.txt" | tee -a "$REPORT"
n_rounds=$(wc -w <<< "$ROUNDS"); n_green=$(grep -c ': green again, ' "$OUT/rounds.txt" || true)
if [ "$n_green" != "$n_rounds" ]; then say "FAILED: $n_green 'green again' lines for $n_rounds rounds"; exit 1; fi
say "  since: $($G since); relay ownership lines from it: $(docker compose logs --no-color --since "$($G since)" relay-1 relay-2 relay-3 2>/dev/null | grep -c '"event":"ownership"' || true)"

say ""
rc=0; $G end || rc=$?
# Fix 3: no round leaves a partition unowned, so PartitionsUnowned in the
# game's alert list could only be startup leaking into the window.
if grep -qx PartitionsUnowned "$OUT/alerts-fired.txt" 2>/dev/null; then
  say "FAILED: PartitionsUnowned in the game's alerts (startup inside the window)"; rc=1
fi
echo
echo "== smoke summary ($REPORT)"
cat "$REPORT"
exit "$rc"
