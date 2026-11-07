#!/usr/bin/env bash
# F1 — opposite-direction transfers on the same two accounts.
# Phase A: CHAOS_LOCK_ORDER=from_to (no handler) → expect deadlocks.
# Phase B: default sorted locks (the handler) → expect zero, all audits pass.
SCENARIO=F01-deadlock; source "$(dirname "$0")/lib.sh"
predict
export WORKERS=${WORKERS:-20} ACCOUNTS=2 DURATION_S=${DURATION_S:-30}

log "PHASE A: locks taken from→to (handler OFF)"
new_run A
# Exported for the WHOLE phase: any later compose command that touches the api
# (e.g. `run load` starting its dependency) must see the same config, or Compose
# would recreate the api without the flag mid-phase.
export CHAOS_LOCK_ORDER=from_to
fresh_stack
docker compose logs api | grep -q CHAOS_FLAGS_ON && echo "ok: api running with CHAOS_LOCK_ORDER=from_to"
start_pipeline; mark_baseline; start_sampler; start_load; wait_load
audit || true   # A6 is expected to FAIL here: that's the point of phase A
A_DEADLOCKS=$(( $(psql_q "SELECT deadlocks FROM pg_stat_database WHERE datname='ledger'") - $(cat "$OUT/deadlocks.before") ))

log "PHASE B: locks sorted by account id (handler ON)"
new_run B
unset CHAOS_LOCK_ORDER
fresh_stack   # recreates api without the flag
start_pipeline; mark_baseline; start_sampler; start_load; wait_load
B_RC=0; audit || B_RC=$?

log "F01 RESULT"
echo "phase A (from→to): $A_DEADLOCKS deadlocks. Expected > 0: proves the scenario can produce the failure."
echo "phase B (sorted):  audit exit $B_RC. Expected 0."
(( A_DEADLOCKS > 0 && B_RC == 0 ))
