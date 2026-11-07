#!/usr/bin/env bash
# F4 — every new transfer is sent 5 times AT ONCE with the same key.
# Expect: each key applied once (A3); all 5 answers identical (load checks it).
SCENARIO=F04-duplicates-in-flight; source "$(dirname "$0")/lib.sh"
predict
export WORKERS=${WORKERS:-20} DURATION_S=${DURATION_S:-30} DUPES_IN_FLIGHT=5
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load; wait_load
audit
