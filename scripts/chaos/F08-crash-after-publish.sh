#!/usr/bin/env bash
# F8 — relay-2 exits right after publishing its 5th batch, BEFORE marking it
# (plan checkpoint). Expect: that batch is published again by whoever owns the
# partition next; the projector counts duplicates and applies each entry once.
SCENARIO=F08-crash-after-publish; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-45}
fresh_stack; start_pipeline; mark_baseline; start_sampler
CHAOS_CRASH_AFTER_PUBLISH=5 docker compose up -d --no-deps --force-recreate relay-2
start_load
wait_until "relay-2 crashed after publishing (CHAOS_CRASH_AFTER_PUBLISH)" 60 sh -c "docker compose logs relay-2 | grep -q CHAOS_CRASH_AFTER_PUBLISH"
echo "-- t=$(since "$LOAD_T0")s relay-2 exited between publish and mark"
at 25; docker compose up -d --no-deps --force-recreate relay-2   # back, flag off
wait_until "3 relays again" 60 owners_are 12 3
wait_load; audit
echo "Expected evidence: 'projector duplicate' > 0 above."
