#!/usr/bin/env bash
# F9 — Redpanda restarted under load. Expect: relays' publishes fail and back
# off, nothing is marked sent until acked, everything arrives after (A5, A7).
SCENARIO=F09-redpanda-restart; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-60}
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load
at 20; docker compose restart redpanda
wait_until "redpanda healthy again" 120 sh -c "docker compose ps redpanda | grep -q healthy"
wait_load; audit
echo "publish_failed log lines: $(grep -c publish_failed "$OUT/services.log" || true)"
