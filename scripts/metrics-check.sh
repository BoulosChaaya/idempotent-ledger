#!/usr/bin/env bash
# End-to-end check of the metrics pipeline (CI, and the laptop):
#   monitor + Prometheus up → every scrape target healthy
#   → the system's state read back THROUGH Prometheus matches what the
#     database says after ./scripts/e2e-pipeline.sh: nothing unsent,
#     12 partitions with one owner each, ledger sums to 0, projector caught up.
# Assumes e2e-pipeline.sh already ran (relays and projector are up).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

PROM=http://127.0.0.1:9090

wait_until() { # description, timeout seconds, command...
  local what=$1 timeout=$2; shift 2
  for _ in $(seq 1 "$timeout"); do
    if "$@"; then echo "ok: $what"; return 0; fi
    sleep 1
  done
  echo "FAILED: $what (after ${timeout}s)"; return 1
}

# Instant query → the single value, or empty if there's no result.
# node parses the JSON: it's already on the host (lib.sh), jq may not be.
prom() {
  curl -sS --fail --get --data-urlencode "query=$1" "$PROM/api/v1/query" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s).data.result;process.stdout.write(r.length?r[0].value[1]:"")})'
}
is() { [ "$(prom "$1")" = "$2" ]; }      # query, expected value
at_least() { local v; v=$(prom "$1"); [ -n "$v" ] && node -e "process.exit(Number('$v') >= $2 ? 0 : 1)"; }

echo "== start monitor and prometheus"
docker compose up -d --wait --wait-timeout 120 monitor prometheus

targets_up() { # every configured target scraped successfully
  local out
  out=$(curl -sS --fail "$PROM/api/v1/targets?state=active" |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s).data.activeTargets;
      const down=t.filter(x=>x.health!=="up").map(x=>x.labels.job+"/"+x.labels.instance+" "+x.health);
      console.log(t.length+" "+(down.join(",")||"none"))})')
  echo "   targets: $out"
  [ "$out" = "8 none" ]
}
wait_until "8 scrape targets up (api, 3 relays, projector, monitor, redpanda, prometheus)" 60 targets_up

echo "== system state through Prometheus"
wait_until "monitor reads postgres and kafka"       30 is 'min(monitor_source_up)' 1
wait_until "ledger sums to 0 (I1)"                  30 is 'ledger_balance_sum_cents' 0
wait_until "outbox fully published"                 30 is 'sum(ledger_outbox_unsent_events)' 0
wait_until "3 relays live"                          30 is 'ledger_relays_live' 3
wait_until "12 partitions owned"                    30 is 'ledger_partitions_owned' 12
wait_until "no partition owned twice (A8)"          30 is 'ledger_partition_max_owners' 1
wait_until "projector group caught up on Kafka"     60 is 'sum(ledger_projector_kafka_lag_messages)' 0
wait_until "API counted the e2e transfers"          30 at_least 'sum(ledger_transfer_requests_total{outcome="created"})' 21
wait_until "projector recorded end-to-end lag"      30 at_least 'projector_event_lag_seconds_count' 1
wait_until "relays published events"                30 at_least 'sum(relay_events_published_total)' 1

echo "== readings"
echo "   relays owning partitions:  $(prom 'count(relay_partitions_owned > 0)')"
echo "   API p95 latency, POST /transfers (s): $(prom 'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{route="/transfers"}[5m])))')"
echo "   pipeline p95 lag, write → projected (s): $(prom 'histogram_quantile(0.95, sum by (le) (rate(projector_event_lag_seconds_bucket[5m])))')"
echo "   projection lag (entries): $(prom 'ledger_projection_lag_entries')"
echo "   firing alerts: $(curl -sS "$PROM/api/v1/alerts" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).data.alerts.filter(x=>x.state==="firing").map(x=>x.labels.alertname);console.log(a.join(", ")||"none")})')"
