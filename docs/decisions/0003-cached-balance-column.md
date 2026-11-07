# 0003 — Cached balance on accounts

- **Choice:** keep `accounts.balance`, updated in the same transaction as the entries.
- **Alternative:** compute balance as `SUM(entries.amount)` on every transfer.
- **Why:** the overdraft check needs one locked row, not a scan of history that grows forever. The risk (cache drifting from entries) is covered by audit query A4 after every chaos run.
