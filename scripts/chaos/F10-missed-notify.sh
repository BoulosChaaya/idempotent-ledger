#!/usr/bin/env bash
# F10 — relays run WITHOUT LISTEN (CHAOS_NO_LISTEN=1), so NOTIFY never wakes
# them. Expect: still drains via the 1 s poll; outbox lag p50 ≈ hundreds of ms
# instead of a few ms. Compare with the lag line of any other run.
SCENARIO=F10-missed-notify; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-30} WORKERS=${WORKERS:-10}
fresh_stack
export CHAOS_NO_LISTEN=1   # whole run
docker compose up -d relay-1 relay-2 relay-3 projector
docker compose logs relay-1 | grep -q CHAOS_FLAGS_ON && echo "ok: relays running without LISTEN"
wait_until "12 partitions owned by 3 relays" 60 owners_are 12 3
mark_baseline; start_sampler; start_load; wait_load; audit
