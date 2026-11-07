#!/usr/bin/env bash
# F13 — relay-2 SIGKILLed under load, back after 20 s. Expect: survivors take its
# 4 partitions within ~1-2 s (6/6), then 4/4/4 again; no partition ever has two
# owners (A8); everything delivered once (A5, A7).
SCENARIO=F13-relay-dies; source "$(dirname "$0")/lib.sh"
predict
export DURATION_S=${DURATION_S:-60}
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load
at 20; docker compose kill relay-2; T=$(date +%s)
wait_until "survivors own all 12 (2 relays)" 30 owners_are 12 2; echo "takeover took $(since "$T")s"
at 40; docker compose up -d relay-2
wait_until "3 relays again" 30 owners_are 12 3
wait_load; audit
