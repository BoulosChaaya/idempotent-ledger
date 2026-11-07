#!/usr/bin/env bash
# F11 — projector SIGKILLed under load, restarted 15 s later. Expect: events
# processed but not yet committed to Kafka are redelivered and counted as
# duplicates; projection still exact (A5, A7).
SCENARIO=F11-projector-killed; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-60}
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load
at 20; docker compose kill projector
at 35; docker compose up -d projector
wait_load; audit
