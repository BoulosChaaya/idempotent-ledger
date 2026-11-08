#!/usr/bin/env bash
# End-to-end check of distributed tracing (CI, and the laptop):
#   Jaeger up → api, relays and projector restarted with tracing on
#   → one transfer, sent with a trace id this script chose
#   → that ONE trace in Jaeger contains spans from all three services:
#     POST /transfers + ledger.transfer + its SQL (api),
#     two "send ledger.entries" (relay, one per entry),
#     two "process ledger.entries" (projector), all parented, not just linked.
# Assumes the stack is up (e2e-pipeline.sh ran). Leaves tracing ON afterwards;
# `docker compose up -d api relay-1 relay-2 relay-3 projector` without the
# variable turns it off again.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

API=http://127.0.0.1:3000
JAEGER=http://127.0.0.1:16686

wait_until() { # description, timeout seconds, command...
  local what=$1 timeout=$2; shift 2
  for _ in $(seq 1 "$timeout"); do
    if "$@"; then echo "ok: $what"; return 0; fi
    sleep 1
  done
  echo "FAILED: $what (after ${timeout}s)"; return 1
}

echo "== jaeger, then the services with tracing on"
docker compose up -d jaeger
# Jaeger v2's public query API is /api/v3 (OTLP JSON). The older internal
# /api/services route no longer exists in 2.23.
jaeger_up() { curl -sS --fail "$JAEGER/api/v3/services" >/dev/null 2>&1; }
wait_until "jaeger answering" 60 jaeger_up
export OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 TRACE_SAMPLE_RATIO=1
docker compose up -d --wait --wait-timeout 120 --no-deps api
docker compose up -d --no-deps relay-1 relay-2 relay-3 projector
owners_ok() {
  [ "$(docker compose exec -T postgres psql -U postgres -d ledger -tAc \
    "SELECT COUNT(DISTINCT objid) || ' ' || COUNT(DISTINCT pid) FROM pg_locks
     WHERE locktype='advisory' AND granted AND objsubid=2 AND classid=734251")" = "12 3" ]
}
wait_until "relays own all 12 partitions again" 60 owners_ok

echo "== one traced transfer"
# A trace id chosen here, sent as W3C traceparent, so the script can fetch
# exactly this trace. The API accepts the caller's trace id (internal API)
# but not its sampling decision (decision 0013); the ratio here is 1.
TRACE_ID=$(node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))')
PARENT=$(node -e 'console.log(require("crypto").randomBytes(8).toString("hex"))')
acct() { curl -sS -X POST "$API/accounts" -H 'content-type: application/json' -d "{\"kind\":\"$1\"}" | sed -E 's/.*"id":"([0-9]+)".*/\1/'; }
SRC=$(acct system); DST=$(acct customer)
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$API/transfers" \
  -H 'content-type: application/json' -H "idempotency-key: trace-check-$TRACE_ID" \
  -H "traceparent: 00-$TRACE_ID-$PARENT-01" \
  -d "{\"from_account_id\":$SRC,\"to_account_id\":$DST,\"amount\":100}")
[ "$code" = 201 ] || { echo "transfer → HTTP $code"; exit 1; }
echo "ok: transfer accepted, trace id $TRACE_ID"

# Summarise the trace: which services, how many spans of each kind, and
# whether every span's parent is in the trace (one tree, nothing orphaned).
summary() {
  # /api/v3/traces/<id> answers {"result": OTLP TracesData}; 404 until the
  # spans arrive (the exporters batch for up to 5 s).
  { curl -sS --fail "$JAEGER/api/v3/traces/$TRACE_ID" 2>/dev/null || echo '{}'; } | node -e '
    let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{
      const rs = JSON.parse(s).result?.resourceSpans ?? [];
      const spans = rs.flatMap(r => {
        const svc = r.resource?.attributes?.find(a => a.key === "service.name")?.value?.stringValue;
        return (r.scopeSpans ?? []).flatMap(ss => (ss.spans ?? []).map(sp => ({ ...sp, svc })));
      });
      if (!spans.length) { console.log("none yet"); return; }
      const ids = new Set(spans.map(x => x.spanId));
      const count = (name) => spans.filter(x => x.name === name).length;
      const orphans = spans.filter(x => x.parentSpanId && !ids.has(x.parentSpanId)).length;
      const services = [...new Set(spans.map(x => x.svc))].sort().join(",");
      console.log([services, "transfer="+count("ledger.transfer"), "send="+count("send ledger.entries"),
        "process="+count("process ledger.entries"), "spans="+spans.length, "orphans="+orphans].join(" "));
    })'
}
trace_complete() {
  local out; out=$(summary)
  echo "   $out"
  # The client's own parent span isn't in Jaeger, so exactly 1 orphan: the root.
  [[ "$out" == "ledger-api,ledger-projector,ledger-relay transfer=1 send=2 process=2 "*" orphans=1" ]]
}
wait_until "one trace spans api → relay → projector (2 sends, 2 processes)" 60 trace_complete

echo "== readings"
echo "   open: $JAEGER/trace/$TRACE_ID"
echo "TRACE CHECK PASSED"
