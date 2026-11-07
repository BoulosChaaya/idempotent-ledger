#!/usr/bin/env bash
# F2 — many concurrent debits on few, nearly empty accounts.
# Expect: lots of 409 insufficient_funds, no customer balance ever below 0 (A4).
SCENARIO=F02-overdraft-race; source "$(dirname "$0")/lib.sh"
predict
export WORKERS=${WORKERS:-50} ACCOUNTS=3 FUNDING=5000 DURATION_S=${DURATION_S:-30}
fresh_stack; start_pipeline; mark_baseline; start_sampler; start_load; wait_load
psql_q "SELECT 'customer balances: ' || string_agg(balance::text, ', ') FROM accounts WHERE kind='customer'"
audit
