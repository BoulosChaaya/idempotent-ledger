#!/usr/bin/env bash
# F9 — Redpanda down for 20 s under load, then back. 20 s is longer than the
# producer's 10 s message timeout (src/relay/publisher.ts), so sends really FAIL
# and the relay's own backoff path runs, not just the Kafka client's internal
# retries (a quick restart is absorbed by those; the first CI run showed 0
# publish failures). Expect: no API errors, nothing marked sent until acked,
# everything arrives after (A5, A7).
SCENARIO=F09-redpanda-restart; source "$(dirname "$0")/lib.sh"
export DURATION_S=${DURATION_S:-60}
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load
at 20; docker compose stop redpanda
at 40; docker compose start redpanda
wait_until "redpanda healthy again" 120 sh -c "docker compose ps redpanda | grep -q healthy"
wait_load; audit
echo "publish_failed log lines: $(grep -c publish_failed "$OUT/services.log" || true)"
