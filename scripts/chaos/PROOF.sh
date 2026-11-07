#!/usr/bin/env bash
# The plan's proof of work: 50 concurrent workers retrying with the same keys;
# mid-run Redpanda restarts, then a relay is killed. Audits must pass.
# Three runs in a row, each on a fresh stack (plan Phase 4 gate).
SCENARIO=PROOF; source "$(dirname "$0")/lib.sh"
predict
export WORKERS=50 DURATION_S=${DURATION_S:-90} DUP_RETRY_PCT=20
results=()
for run in 1 2 3; do
  log "PROOF RUN $run of 3"
  new_run "r$run"
  fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load
  at 25; docker compose restart redpanda
  at 50; docker compose kill relay-3
  at 70; docker compose up -d relay-3
  wait_load
  if audit; then results+=("run $run PASSED ($OUT)"); else results+=("run $run FAILED ($OUT)"); fi
done
log "PROOF RESULT"; printf '%s\n' "${results[@]}"
! printf '%s\n' "${results[@]}" | grep -q FAILED
