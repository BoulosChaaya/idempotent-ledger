# F5: The same key is reused with a different amount

| | |
|---|---|
| Design row | [docs/design.md §5](../design.md), F5 |
| Handler claimed | SHA-256 fingerprint mismatch → 422 |
| Invariants / audits | I3 |
| Script | [`scripts/chaos/F05-key-reuse.sh`](../../scripts/chaos/F05-key-reuse.sh) |
| Injection | curl: 100 cents, then 999 cents with the same key. |
| Machine | HP dv6, i7-2630QM, 8 GB, Docker Compose (**laptop numbers**) |

## What to look at

Status of the second call? Final balance?

## Actual

`F05keyreuse-20261108-043343`, dv6, Nov 8, 2026.

```
first: HTTP 201
second (amount changed): {"error":"idempotency_key_reused","message":"this Idempotency-Key was already used with a different request"} HTTP 422
account balance: 100, transfers with that key: 1
F05 PASSED
```

## Notes

- Same key, amount changed from 100 to 999: **422 `idempotency_key_reused`**. The original transfer stands (balance 100, exactly one transfer for the key).
- The comparison is a SHA-256 fingerprint of the operation plus the fields in sorted order (decision 0005), so a reordered JSON body is still the same request, while any changed value is a different one.
- Returning the stored 201 instead would hide a client bug; applying the new amount would break the key's promise. 422 says plainly that the client reused a key for a different payment.

## Fix PR

None needed.
