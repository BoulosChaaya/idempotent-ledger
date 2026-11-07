#!/usr/bin/env bash
# F6 — the API process is SIGKILLed under load, mid-transaction, then restarted.
# Expect: clients see network errors and retry; no half-written transfer (A2);
# no key applied twice (A3).
SCENARIO=F06-api-killed; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-60}
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load
at 20; docker compose kill api
at 30; docker compose up -d api; wait_until "api healthy again" 60 curl -sf http://127.0.0.1:3000/health
wait_load; audit
