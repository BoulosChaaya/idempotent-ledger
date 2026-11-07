# 0001 — Money as BIGINT minor units

- **Choice:** store amounts as `BIGINT` cents, parse and serialize as integers end to end.
- **Alternative:** `NUMERIC(19,4)` in Postgres, or JS `number`.
- **Why:** floats can't represent 0.10 exactly, so sums drift; `NUMERIC` works in Postgres but becomes a string or float in Node. Integers stay exact everywhere. Node's `pg` returns BIGINT as a string, so the code parses it to `BigInt`, never `Number`.

Reference: https://www.postgresql.org/docs/17/datatype-numeric.html
