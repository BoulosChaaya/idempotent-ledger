#!/usr/bin/env bash
# F5 — same Idempotency-Key, different amount. Expect: 422, original stands.
SCENARIO=F05-key-reuse; source "$(dirname "$0")/lib.sh"
predict
fresh_stack
API=http://127.0.0.1:3000
acct() { curl -sS -X POST $API/accounts -H 'content-type: application/json' -d "{\"kind\":\"$1\"}" | sed -E 's/.*"id":"([0-9]+)".*/\1/'; }
SRC=$(acct system); A=$(acct customer)
first=$(curl -sS -o /dev/null -w '%{http_code}' -X POST $API/transfers -H 'content-type: application/json' -H "idempotency-key: f05-$A" -d "{\"from_account_id\":$SRC,\"to_account_id\":$A,\"amount\":100}")
second=$(curl -sS -w ' HTTP %{http_code}' -X POST $API/transfers -H 'content-type: application/json' -H "idempotency-key: f05-$A" -d "{\"from_account_id\":$SRC,\"to_account_id\":$A,\"amount\":999}")
echo "first: HTTP $first"; echo "second (amount changed): $second"
bal=$(psql_q "SELECT balance FROM accounts WHERE id=$A"); n=$(psql_q "SELECT COUNT(*) FROM transfers WHERE idempotency_key='f05-$A'")
echo "account balance: $bal, transfers with that key: $n"
[ "$first" = 201 ] && [[ "$second" == *"HTTP 422"* ]] && [ "$bal" = 100 ] && [ "$n" = 1 ] && echo "F05 PASSED"
