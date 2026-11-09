#!/usr/bin/env bash
# Latency against offered load (Phase 5d, docs/perf/README.md, decision 0015).
#
#   fresh stack → 3 relays + projector → for each rate in RATES: one k6 run
#   (open model, constant arrival rate, STEP_S seconds) → wait for the
#   pipeline to drain → next rate → the chaos audit over the whole run
#   (money conserved, nothing applied twice, projection = ledger).
#
# Usage: ./scripts/perf/run.sh
#   RATES="25 50 100 200 300 400"  transfers/s to step through (default; spans
#                              the ~285/s the closed-model chaos load reached in F13 run 2)
#   STEP_S=60                  seconds per rate
#   WARMUP_RATE=50 WARMUP_S=30 an unrecorded first step (0 s = none): a freshly
#                              started API is slower for its first traffic, and
#                              without this the first recorded rate absorbed it
#                              (results.md, run 2)
#   OBSERVE=1                  also start metrics, dashboards and tracing (costs
#                              throughput on the laptop; off for recorded numbers)
# Evidence: perf-runs/<run>/ (k6 logs, one JSON per rate, results.md, audit.txt).
SCENARIO=perf; RUNS_DIR=perf-runs; source "$(dirname "$0")/../chaos/lib.sh"

RATES=${RATES:-"25 50 100 200 300 400"}
STEP_S=${STEP_S:-60}
ACCOUNTS=${ACCOUNTS:-20}

fresh_stack; start_pipeline; mark_baseline; start_sampler

WARMUP_RATE=${WARMUP_RATE:-50}
WARMUP_S=${WARMUP_S:-30}

outbox_drained() { [ "$(psql_q "SELECT COUNT(*) FROM outbox WHERE sent_at IS NULL")" = 0 ]; }

step() { # tag rate seconds: one k6 run → $OUT/<tag>.json
  local tag=$1 rate=$2 secs=$3 rc
  set +e
  docker compose --profile perf run --rm --no-deps \
    -e RUN_ID="$RUN_ID" -e KEY_TAG="$tag" -e RATE="$rate" -e DURATION="${secs}s" -e ACCOUNTS="$ACCOUNTS" \
    k6 run --quiet /scripts/transfers.js > "$OUT/k6-$tag.log" 2>&1
  rc=$?
  set -e
  # k6 exits 99 when a threshold fails (here: a replay mismatch).
  grep -v '^K6_RESULT ' "$OUT/k6-$tag.log" | grep -E '^(rate|created|transfer ms)' || true
  grep '^K6_RESULT ' "$OUT/k6-$tag.log" | sed 's/^K6_RESULT //' > "$OUT/$tag.json" || true
  if [ ! -s "$OUT/$tag.json" ]; then
    echo "FAILED: k6 produced no result for step $tag (exit $rc); see $OUT/k6-$tag.log"; exit 1
  fi
  [ "$rc" = 0 ] || echo "k6 exit code $rc (99 = a correctness threshold failed)"
  wait_until "outbox drained before the next step" 300 outbox_drained
}

if [ "$WARMUP_S" -gt 0 ]; then
  log "warm-up: $WARMUP_RATE/s for ${WARMUP_S}s (not recorded; still audited)"
  step warmup "$WARMUP_RATE" "$WARMUP_S"
fi

for rate in $RATES; do
  log "rate $rate/s for ${STEP_S}s"
  step "r$rate" "$rate" "$STEP_S"
done

log "results (numbers from this machine)"
# The chaos audit reads a report.json: total 201s for this run's transfer
# keys (A3) and how many funding transfers to expect (A3b).
node -e '
  const fs = require("fs"); const [out, rates, accounts] = process.argv.slice(1);
  const rs = rates.trim().split(/\s+/).map((r) => JSON.parse(fs.readFileSync(`${out}/r${r}.json`, "utf8")));
  // The warm-up is left out of the table but not out of the audit: its
  // transfers and funded accounts are in the database like any others.
  const audited = fs.existsSync(`${out}/warmup.json`) ? [...rs, JSON.parse(fs.readFileSync(`${out}/warmup.json`, "utf8"))] : rs;
  const created = audited.reduce((n, r) => n + r.created, 0);
  fs.writeFileSync(`${out}/report.json`, JSON.stringify({ final: { 201: created }, config: { ACCOUNTS: Number(accounts) * audited.length } }));
  const rows = rs.map((r) => `| ${r.rate_target} | ${r.rate_achieved} | ${r.dropped_iterations} | ${r.transfer_ms.p50} | ${r.transfer_ms.p95} | ${r.transfer_ms.p99} | ${r.transfer_ms.max} | ${r.retries} | ${r.failed} | ${r.replay_mismatch} / ${r.replay_unverified} |`);
  const md = ["| Target /s | Achieved /s | Dropped | p50 ms | p95 ms | p99 ms | max ms | Retries | Failed | Replay mismatch / unverified |",
              "|---|---|---|---|---|---|---|---|---|---|", ...rows].join("\n");
  fs.writeFileSync(`${out}/results.md`, md + "\n");
  console.log(md);
' "$OUT" "$RATES" "$ACCOUNTS"

audit
