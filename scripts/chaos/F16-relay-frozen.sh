#!/usr/bin/env bash
# F16 — relay-2 frozen (docker compose pause) with its connection open.
# Expect: Postgres ends its idle session after ~15 s (idle_session_timeout),
# survivors take over; on unpause relay-2 finds its session gone and rejoins.
SCENARIO=F16-relay-frozen; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-70}
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load
at 15; docker compose pause relay-2; T=$(date +%s)
wait_until "frozen relay's partitions taken over" 45 owners_are 12 2; echo "detected + taken over after $(since "$T")s (design: ~15s)"
at 45; docker compose unpause relay-2
wait_until "relay-2 rejoined" 30 owners_are 12 3
wait_load; audit
