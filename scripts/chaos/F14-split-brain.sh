#!/usr/bin/env bash
# F14 — relay-2's DB session is terminated from outside every 2 s for 40 s
# (like a network cut), while its process keeps running and publishing.
# Expect: it can never mark rows after losing the session; others republish;
# the projector counts duplicates/early and applies each entry once, in order.
SCENARIO=F14-split-brain; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-60}
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load
at 10
for i in $(seq 1 20); do
  psql_q "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='relay:relay-2'" >/dev/null || true
  sleep 2
done
echo "-- t=$(since "$LOAD_T0")s cuts done"
wait_load; audit
echo "relay-2 session_lost lines: $(grep relay-2 "$OUT/services.log" | grep -c session_lost || true)"
