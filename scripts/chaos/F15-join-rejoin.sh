#!/usr/bin/env bash
# F15 — relays join, leave and rejoin under load: 1 → 2 → 3, kill relay-1,
# bring it back. Expect: ownership converges each time; never two owners (A8).
SCENARIO=F15-join-rejoin; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-60}
fresh_stack
docker compose up -d relay-1 projector
wait_until "relay-1 alone owns 12" 60 owners_are 12 1
mark_baseline; start_sampler; start_load
at 10; docker compose up -d relay-2; wait_until "2 relays" 30 owners_are 12 2
at 20; docker compose up -d relay-3; wait_until "3 relays" 30 owners_are 12 3
at 30; docker compose kill relay-1;  wait_until "2 relays after kill" 30 owners_are 12 2
at 45; docker compose up -d relay-1; wait_until "3 relays after rejoin" 30 owners_are 12 3
wait_load; audit
