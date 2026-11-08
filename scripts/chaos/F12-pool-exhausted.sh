#!/usr/bin/env bash
# F12 — 50 workers against an API with only 2 DB connections and a 100 ms limit
# on waiting for one. Expect: fast 503 + Retry-After instead of hangs; clients
# retry the same key; nothing doubled (A3).
#
# Why 100 ms: the first laptop run used the default 2 s, and with 2 connections
# no request queued that long (p99 358 ms), so the 503 path never ran. The
# queue wait has to exceed the acquire timeout for this scenario to test it.
SCENARIO=F12-pool-exhausted; source "$(dirname "$0")/lib.sh"
export DURATION_S=${DURATION_S:-30} WORKERS=${WORKERS:-50}
export DB_POOL_MAX=2 DB_POOL_ACQUIRE_TIMEOUT_MS=100   # whole run, so no compose command recreates the api with defaults
fresh_stack
start_pipeline; mark_baseline; start_sampler; start_load; wait_load; audit
n503=$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(r.retries["503"]??0)' "$OUT/report.json")
echo "503 retries seen by clients: $n503 (must be > 0, or this run didn't exercise the handler)"
(( n503 > 0 ))
