#!/usr/bin/env bash
# F7 — ALL relays killed under load for 25 s, then started again.
# Expect: transfers keep committing; events wait in the outbox; after restart
# everything drains and the projection matches (A5, A7). Watch outbox lag max.
SCENARIO=F07-relays-down; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-60}
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load
at 15; docker compose kill relay-1 relay-2 relay-3
at 30; echo "unsent while relays are down: $(psql_q "SELECT COUNT(*) FROM outbox WHERE sent_at IS NULL")"
at 40; docker compose up -d relay-1 relay-2 relay-3; wait_until "relays own all partitions again" 60 owners_are 12 3
wait_load; audit
