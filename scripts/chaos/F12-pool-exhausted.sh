#!/usr/bin/env bash
# F12 — 50 workers against an API with only 2 DB connections. Expect: fast 503 +
# Retry-After instead of hangs; clients retry the same key; nothing doubled (A3).
SCENARIO=F12-pool-exhausted; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-30} WORKERS=${WORKERS:-50}
export DB_POOL_MAX=2   # whole run, so no compose command recreates the api with 10
fresh_stack
start_pipeline; mark_baseline; start_sampler; start_load; wait_load; audit
echo "Expected evidence: retries {\"503\": N} with N > 0 in the load summary."
