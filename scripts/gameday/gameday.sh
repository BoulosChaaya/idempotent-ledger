#!/usr/bin/env bash
# Game day (Phase 5f): break the running system on purpose, one round at a
# time, and find and fix it through the dashboards, alerts, logs and traces.
# The guide is docs/gameday/README.md; this script only sets up, breaks,
# checks and tidies up. You find the problem and type the fix yourself.
#
#   ./scripts/gameday/gameday.sh up          fresh stack, everything observed, light steady load
#   ./scripts/gameday/gameday.sh status      the green check: is everything healthy right now?
#   ./scripts/gameday/gameday.sh wait-green  status every 5 s until green (default up to 300 s)
#   ./scripts/gameday/gameday.sh break N     break round N (1 to 6); only from green
#   ./scripts/gameday/gameday.sh since       the last break's time, for docker compose logs --since
#   ./scripts/gameday/gameday.sh slowest     links to the traced transfers whose events waited longest
#   ./scripts/gameday/gameday.sh note "..."  save a line in this game's notes
#   ./scripts/gameday/gameday.sh end         stop the load, audit everything, print what to send
#
# One game = one run folder, gameday-runs/<run>/, kept across commands in
# gameday-runs/.state. Load: 4 clients, each sending a transfer every ~0.2 s
# (~20/s), retrying like a correct client, for up to 3 hours.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

STATE=gameday-runs/.state
LOAD_CONTAINER=ledger-gameday-load
CMD=${1:-help}

# Prometheus, Grafana and the operator page always on; 20% of transfers traced
# (about 4 traces a second at this load; Jaeger keeps the last 20,000).
export OBSERVE=1
export TRACE_SAMPLE_RATIO=${TRACE_SAMPLE_RATIO:-0.2}

if [ -f "$STATE" ]; then
  # shellcheck disable=SC1090
  source "$STATE"   # GAME_RUN_ID, LOAD_T0, ROUND, ROUND_T0, LAST_BREAK_T0
  export OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318
fi

case "$CMD" in
  up)
    if [ -f "$STATE" ]; then
      echo "A game is already running (${GAME_RUN_ID}). Finish it first: ./scripts/gameday/gameday.sh end"
      exit 1
    fi
    ;;
  status|wait-green|break|since|slowest|note|end)
    if [ ! -f "$STATE" ]; then echo "No game running. Start one: ./scripts/gameday/gameday.sh up"; exit 1; fi
    export KEEP_RUN_ID=$GAME_RUN_ID
    ;;
  *)
    sed -n '2,18p' scripts/gameday/gameday.sh | sed 's/^# \{0,1\}//'
    exit 0
    ;;
esac

SCENARIO=gameday; RUNS_DIR=gameday-runs
# shellcheck source=../chaos/lib.sh
source scripts/chaos/lib.sh

save_state() {
  mkdir -p gameday-runs
  printf 'GAME_RUN_ID=%q\nLOAD_T0=%q\nROUND=%q\nROUND_T0=%q\nLAST_BREAK_T0=%q\n' \
    "$RUN_ID" "$LOAD_T0" "${ROUND:-}" "${ROUND_T0:-}" "${LAST_BREAK_T0:-}" > "$STATE"
}

ts() { date '+%H:%M:%S'; }
record() { echo "$(ts)  $*" | tee -a "$OUT/rounds.txt"; }

# ---- what the green check reads --------------------------------------------

SERVICES="postgres redpanda api relay-1 relay-2 relay-3 projector monitor prometheus grafana jaeger dashboard"

# Firing alerts, one per line: name and the label that says which thing.
firing_alerts() {
  curl -sS --max-time 5 http://127.0.0.1:9090/api/v1/alerts 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let alerts;
      try { alerts = JSON.parse(s).data.alerts; } catch { console.log("(Prometheus not reachable)"); return; }
      for (const a of alerts.filter((a) => a.state === "firing")) {
        const l = a.labels, which = l.source || l.instance || "";
        console.log(which ? `${l.alertname} (${which})` : l.alertname);
      }
    });'
}

# One line per check: "ok|NO  text". Exit 0 only when every check is ok.
green_check() {
  local bad=0 line

  local states not_running
  states=$(docker compose ps -a --format '{{.Service}} {{.State}}' 2>/dev/null)
  not_running=$(for s in $SERVICES; do
    st=$(awk -v s="$s" '$1 == s { print $2 }' <<< "$states")
    [ "$st" = running ] || echo "$s ${st:-missing}"
  done | paste -sd, - | sed 's/,/, /g')
  if [ -z "$not_running" ]; then echo "  ok   all 12 services running"
  else echo "  NO   not running: $not_running"; bad=$((bad+1)); fi

  local owners
  owners=$(psql_q "SELECT COUNT(DISTINCT objid) || ' ' || COUNT(DISTINCT pid) FROM pg_locks
                   WHERE locktype='advisory' AND granted AND objsubid=2 AND classid=734251" 2>/dev/null || echo "? ?")
  if [ "$owners" = "12 3" ]; then echo "  ok   12 of 12 partitions owned, by 3 relays"
  else echo "  NO   partitions owned / relays owning them: ${owners/ / \/ } (want 12 / 3)"; bad=$((bad+1)); fi

  local unsent age
  read -r unsent age < <(psql_q "SELECT COUNT(*) || ' ' || COALESCE(EXTRACT(EPOCH FROM now() - MIN(created_at))::int, 0)
                                  FROM outbox WHERE sent_at IS NULL" 2>/dev/null || echo "? ?")
  if [ "$age" != "?" ] && (( age < 10 )); then echo "  ok   outbox: $unsent unsent, oldest ${age}s"
  else echo "  NO   outbox: $unsent unsent, oldest ${age}s (want under 10s)"; bad=$((bad+1)); fi

  local lag
  lag=$(psql_q "SELECT COALESCE(SUM(GREATEST(a.entry_seq - COALESCE(p.last_seq, 0), 0)), 0)
                FROM accounts a LEFT JOIN projected_accounts p ON p.account_id = a.id" 2>/dev/null || echo "?")
  if [ "$lag" != "?" ] && (( lag < 1000 )); then echo "  ok   projection lag: $lag entries"
  else echo "  NO   projection lag: $lag entries (want under 1000, the alert's line)"; bad=$((bad+1)); fi

  # A transaction left open holds its row locks for as long as it stays open
  # (round 5). The API's own transactions last milliseconds.
  local longest
  longest=$(psql_q "SELECT COALESCE(EXTRACT(EPOCH FROM max(now() - xact_start))::int, 0) FROM pg_stat_activity
                    WHERE datname = 'ledger' AND xact_start IS NOT NULL AND pid <> pg_backend_pid()" 2>/dev/null || echo "?")
  if [ "$longest" != "?" ] && (( longest < 10 )); then echo "  ok   longest open transaction: ${longest}s"
  else echo "  NO   longest open transaction: ${longest}s (want under 10s)"; bad=$((bad+1)); fi

  local alerts
  alerts=$(firing_alerts)
  if [ -z "$alerts" ]; then echo "  ok   firing alerts: none"
  else echo "  NO   firing alerts: $(paste -sd, - <<< "$alerts" | sed 's/,/, /g')"; bad=$((bad+1)); fi

  if [ "$(docker inspect -f '{{.State.Running}}' "$LOAD_CONTAINER" 2>/dev/null)" = true ]; then
    line=$(docker logs --tail 20 "$LOAD_CONTAINER" 2>&1 | grep 'sent ' | tail -1 | sed 's/^load [^:]*: //')
    echo "  ok   load running: ${line:-starting}"
  else
    echo "  NO   load generator not running"; bad=$((bad+1))
  fi

  return $(( bad > 0 ))
}

# Prints the check; when green with a round open, closes the round.
status_once() {
  local head="GAME DAY STATUS $(ts)"
  [ -n "${ROUND:-}" ] && head+="  (round $ROUND broken $(since "$ROUND_T0")s ago)"
  echo "$head"
  if green_check; then
    echo "GREEN"
    # The round's timing is recorded by its watcher (watch_round), the
    # moment the system turns green again; this only closes the round.
    if [ -n "${ROUND:-}" ]; then ROUND=""; ROUND_T0=""; save_state; fi
    return 0
  fi
  echo "NOT GREEN"
  return 1
}

# Started in the background by `break`: runs the green check every 5 s and
# records, in rounds.txt, when the system first turned NOT green and when it
# turned green again. Those are the system's times, whatever time anyone
# runs `status`. Stops at green, at `end`, at the next break, or after 3 h.
watch_round() { # round, break time
  local n=$1 t0=$2 seen_bad=0 out first
  while :; do
    [ -f "$STATE" ] || return 0
    [ "$(sed -n 's/^LAST_BREAK_T0=//p' "$STATE")" = "$t0" ] || return 0
    if out=$(green_check 2>/dev/null); then
      if (( seen_bad )); then record "round $n: green again, $(since "$t0")s after the break"; return 0; fi
    elif (( ! seen_bad )); then
      seen_bad=1
      first=$(grep -m1 '^  NO' <<< "$out" | sed 's/^  NO *//')
      record "round $n: not green $(since "$t0")s after the break (first: $first)"
    fi
    (( $(since "$t0") < 10800 )) || return 0
    sleep 5
  done
}

# ---- commands ----------------------------------------------------------------

case "$CMD" in
  up)
    docker rm -f "$LOAD_CONTAINER" >/dev/null 2>&1 || true
    fresh_stack; start_pipeline; mark_baseline
    start_sampler >/dev/null 2>&1   # A8, read by the audit at the end
    wait_alerts_quiet
    log "start load: 4 clients, ~20 transfers/s, until you run 'end' (3 h at most)"
    docker compose --profile chaos run -d --name "$LOAD_CONTAINER" \
      -e RUN_ID="$RUN_ID" -e WORKERS=4 -e PACE_MS=200 -e DURATION_S=10800 \
      -e ACCOUNTS=20 -e TIMEOUT_MS=2000 -e DUP_RETRY_PCT=10 load >/dev/null
    wait_until "load running" 120 sh -c "docker logs $LOAD_CONTAINER 2>&1 | grep -q 'workers for'"
    LOAD_T0=$(date +%s); ROUND=""; ROUND_T0=""; save_state
    record "game $RUN_ID started"
    echo
    echo "Where to look (log in to Grafana as admin; password: grep '^GRAFANA_ADMIN_PASSWORD=' .env | cut -d= -f2)"
    echo "  operator page  http://127.0.0.1:3002"
    echo "  Grafana        http://127.0.0.1:3001   (Ledger pipeline dashboard)"
    echo "  alerts         http://127.0.0.1:9090/alerts"
    echo "  traces         http://127.0.0.1:16686"
    echo
    echo "Next: ./scripts/gameday/gameday.sh wait-green"
    ;;

  status)
    status_once || true
    ;;

  wait-green)
    limit=${2:-300}; t0=$(date +%s)
    until status_once; do
      if (( $(since "$t0") >= limit )); then echo "Still not green after ${limit}s."; exit 1; fi
      echo; sleep 5
    done
    ;;

  break)
    n=${2:-}
    case "$n" in 1|2|3|4|5|6) ;; *) echo "Usage: gameday.sh break 1..6"; exit 1 ;; esac
    if [ -n "${ROUND:-}" ]; then
      echo "Round $ROUND is still open: fix it and get to green first (gameday.sh status)."; exit 1
    fi
    echo "Checking green before breaking anything..."
    if ! green_check; then echo "Not green. A round starts only from green."; exit 1; fi
    # The break's time is taken before the break runs: a stop waits for the
    # service to exit, and what it logs on the way out (the projector's
    # "shutdown", round 4) belongs to the round, so --since must include it.
    T_BREAK=$(date +%s)
    case "$n" in
      1) docker compose kill relay-2 >/dev/null 2>&1 ;;
      2) docker compose pause relay-2 >/dev/null 2>&1 ;;
      3) docker compose stop redpanda >/dev/null 2>&1 ;;
      4) docker compose stop projector >/dev/null 2>&1 ;;
      5) # A session that opens a transaction, locks one of the accounts the
         # load uses, and is then left open: someone's console, a script that
         # never committed. Plain psql, connected as an admin would be.
         acct=$(psql_q "SELECT to_account FROM transfers WHERE idempotency_key = '${RUN_ID}-fund-0'")
         [ -n "$acct" ] || { echo "Couldn't find this game's accounts."; exit 1; }
         docker compose exec -d -T postgres sh -c \
           "(echo 'BEGIN; SELECT id FROM accounts WHERE id = $acct FOR UPDATE;'; sleep 7200) | psql -U postgres -d ledger -q" ;;
      6) docker compose stop monitor >/dev/null 2>&1 ;;
    esac
    ROUND=$n; ROUND_T0=$T_BREAK; LAST_BREAK_T0=$ROUND_T0; save_state
    record "round $n: broken"
    watch_round "$n" "$ROUND_T0" > /dev/null 2>&1 &
    echo
    echo "Round $n is broken. Go look: docs/gameday/round-$n.md, step 3."
    ;;

  since)
    # RFC 3339 in UTC, which docker compose logs --since accepts.
    date -u -d "@${LAST_BREAK_T0:-$LOAD_T0}" +%Y-%m-%dT%H:%M:%SZ
    ;;

  slowest)
    # The outbox row carries the transfer's trace context (decision 0013), so
    # the events that waited longest lead straight to their traces. Only
    # sampled ones (flag -01) are in Jaeger.
    echo "Traced transfers whose events waited longest between commit and publish:"
    # Both entries of a transfer share its trace: one line per trace.
    psql_q "SELECT '  ' || round(extract(epoch FROM max(sent_at - created_at)), 1) || ' s  http://127.0.0.1:16686/trace/' || split_part(trace_parent, '-', 2)
            FROM outbox WHERE trace_parent LIKE '%-01' AND sent_at IS NOT NULL
            GROUP BY split_part(trace_parent, '-', 2)
            ORDER BY max(sent_at - created_at) DESC LIMIT ${2:-3}"
    ;;

  note)
    shift
    [ $# -gt 0 ] || { echo 'Usage: gameday.sh note "what you saw"'; exit 1; }
    echo "$(ts)  ${ROUND:+(round $ROUND open) }$*" >> "$OUT/notes.txt"
    echo "saved to $OUT/notes.txt"
    ;;

  end)
    if [ -n "${ROUND:-}" ] && [ "${FORCE:-0}" != 1 ]; then
      echo "Round $ROUND is still open. Fix it and get to green first (gameday.sh status),"
      echo "or end anyway with FORCE=1 (the audit will then likely fail, and say why)."
      exit 1
    fi
    log "stop the load (it finishes the requests in flight, then reports)"
    docker stop -t 150 "$LOAD_CONTAINER" >/dev/null 2>&1 || true
    docker logs "$LOAD_CONTAINER" > "$OUT/load.log" 2>&1 || true
    rc=$(docker inspect -f '{{.State.ExitCode}}' "$LOAD_CONTAINER" 2>/dev/null || echo 1)
    docker rm "$LOAD_CONTAINER" >/dev/null 2>&1 || true
    summarize_load "$rc"
    record "game ended"
    rm -f "$STATE"
    set +e; audit; arc=$?; set -e
    echo
    echo "The stack is still up, so you can keep looking. To remove it: docker compose --profile chaos down -v"
    exit "$arc"
    ;;
esac
