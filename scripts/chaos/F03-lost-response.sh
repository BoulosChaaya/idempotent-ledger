#!/usr/bin/env bash
# F3 — the client gives up on the FIRST attempt after 50 ms, though the server
# often commits anyway, then retries the same key. Expect: many timeout retries,
# every key applied exactly once (A3), replays byte-identical.
SCENARIO=F03-lost-response; source "$(dirname "$0")/lib.sh"
predict
export WORKERS=${WORKERS:-20} DURATION_S=${DURATION_S:-30} FIRST_ATTEMPT_TIMEOUT_MS=50 DUP_RETRY_PCT=30
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load; wait_load
audit
