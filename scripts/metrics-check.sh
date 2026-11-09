#!/usr/bin/env bash
# End-to-end check of the metrics pipeline (CI, and the laptop):
#   monitor + Prometheus + Grafana up → every scrape target healthy
#   → Grafana has its data source and the provisioned dashboard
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

echo "== start monitor, prometheus and grafana"
docker compose up -d --wait --wait-timeout 180 monitor prometheus grafana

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

echo "== grafana"
GRAFANA=http://127.0.0.1:3001
# The admin password lives only in .env (git-ignored). It goes to curl through
# a netrc on a file descriptor, never on the command line, where `ps` and CI
# logs could show it.
GF_PW=$(grep -E '^GRAFANA_ADMIN_PASSWORD=' .env | cut -d= -f2-)
gf() { curl -sS --fail --netrc-file <(printf 'machine 127.0.0.1 login admin password %s\n' "$GF_PW") "$GRAFANA$1"; }
grafana_healthy()      { curl -sS --fail "$GRAFANA/api/health" >/dev/null; }
grafana_needs_login()  { [ "$(curl -s -o /dev/null -w '%{http_code}' "$GRAFANA/api/search")" = 401 ]; }
datasource_ok()        { gf /api/datasources/uid/prometheus/health | grep -q '"status":"OK"'; }
dashboard_provisioned() { gf '/api/search?query=Ledger%20pipeline' | grep -q '"uid":"ledger-pipeline"'; }
wait_until "grafana healthy"                         60 grafana_healthy
wait_until "grafana refuses requests without login"  10 grafana_needs_login
wait_until "data source reaches Prometheus"          30 datasource_ok
wait_until "dashboard 'Ledger pipeline' provisioned" 60 dashboard_provisioned

echo "== light traffic while Prometheus watches"
# The e2e transfers happened before Prometheus started, so rate() over its
# window would see no change and the latency readings would be empty.
# 30 transfers over ~6 s, then two scrape intervals for the rates to form.
API=http://127.0.0.1:3000
acct() { curl -sS -X POST "$API/accounts" -H 'content-type: application/json' -d "{\"kind\":\"$1\"}" | sed -E 's/.*"id":"([0-9]+)".*/\1/'; }
SRC=$(acct system); DST=$(acct customer); RUN=$(date +%s)
for i in $(seq 1 30); do
  curl -sS -o /dev/null -X POST "$API/transfers" -H 'content-type: application/json' \
    -H "idempotency-key: metrics-check-$RUN-$i" -d "{\"from_account_id\":$SRC,\"to_account_id\":$DST,\"amount\":$i}"
  sleep 0.2
done
echo "ok: 30 transfers sent"
sleep 12

echo "== system state through Prometheus"
wait_until "monitor reads postgres and kafka"       30 is 'min(monitor_source_up)' 1
wait_until "ledger sums to 0 (I1)"                  30 is 'ledger_balance_sum_cents' 0
wait_until "outbox fully published"                 30 is 'sum(ledger_outbox_unsent_events)' 0
wait_until "3 relays live"                          30 is 'ledger_relays_live' 3
wait_until "12 partitions owned"                    30 is 'ledger_partitions_owned' 12
wait_until "no partition owned twice (A8)"          30 is 'ledger_partition_max_owners' 1
wait_until "projector group caught up on Kafka"     60 is 'sum(ledger_projector_kafka_lag_messages)' 0
wait_until "API counted the e2e and check transfers" 30 at_least 'sum(ledger_transfer_requests_total{outcome="created"})' 51
wait_until "projector recorded end-to-end lag"      30 at_least 'projector_event_lag_seconds_count' 1
wait_until "relays published events"                30 at_least 'sum(relay_events_published_total)' 1

or_na() { local v; v=$(prom "$1"); echo "${v:-n/a}"; }
# Seconds from Prometheus → "24.5 ms"; "idle" for NaN (no events in the window).
or_na_ms() { local v; v=$(prom "$1"); [ -z "$v" ] && { echo n/a; return; }
  node -e 'const v=Number(process.argv[1]);console.log(Number.isNaN(v)?"idle":(v*1000).toFixed(1)+" ms")' "$v"; }
echo "== readings"
echo "   relays owning partitions:  $(or_na 'count(relay_partitions_owned > 0)')"
echo "   API p95 latency, POST /transfers: $(or_na_ms 'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{route="/transfers"}[1m])))')"
echo "   pipeline p95 lag, write → projected: $(or_na_ms 'histogram_quantile(0.95, sum by (le) (rate(projector_event_lag_seconds_bucket[1m])))')"
echo "   projection lag (entries): $(or_na 'ledger_projection_lag_entries')"
echo "   firing alerts: $(curl -sS "$PROM/api/v1/alerts" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).data.alerts.filter(x=>x.state==="firing").map(x=>x.labels.alertname);console.log(a.join(", ")||"none")})')"
