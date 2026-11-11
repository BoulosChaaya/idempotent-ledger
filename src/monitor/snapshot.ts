import type pg from 'pg';
import { MEMBER_LOCK_NS, PARTITION_COUNT, PARTITION_LOCK_NS } from '../relay/partitions.js';

// What the monitor reads at each scrape (observability-design.md §4, decision 0011).
// Everything here is SYSTEM state, measured from outside the processes it
// describes: it stays true when the relays or the projector are dead, which
// is exactly when their own /metrics go silent.

export interface PartitionBacklog {
  partition: number;
  unsent: number;
  oldestAgeSeconds: number; // 0 when nothing is waiting
}

export interface DbSnapshot {
  backlog: PartitionBacklog[]; // always 12 rows, one per outbox partition
  relaysLive: number; // sessions holding a membership lock
  partitionsOwned: number; // distinct partitions with a live lock holder
  maxOwnersPerPartition: number; // A8 live: must never exceed 1
  ledgerSum: bigint; // I1 live: sum of all balances, must be 0
  projectionLagEntries: bigint; // ledger entries not yet reflected in the projection
  projectorCounters: Record<string, bigint>; // durable totals (applied, duplicate, …)
  activity: DbActivity;
}

// Other sessions' open transactions and lock waits (migration 0008).
export interface DbActivity {
  oldestTransactionSeconds: number; // 0 when no transaction is open
  oldestApplication: string; // '' when none
  oldestState: string; // '' when none
  lockWaiters: number;
}

// One round trip per question, all read-only. Column-level grants for the
// monitor role are in migration 0005; it can't read transfer details or keys.
export async function readDb(db: pg.ClientBase | pg.Pool): Promise<DbSnapshot> {
  // LEFT JOIN from all 12 partitions, so an empty partition reports 0 instead
  // of disappearing (a missing series looks like "no data", not "healthy").
  // The sent_at IS NULL predicate matches the partial index the relays use.
  const backlog = await db.query<{ partition: number; unsent: string; oldest: string }>(
    `SELECT p.partition,
            COUNT(o.id)::text AS unsent,
            COALESCE(EXTRACT(EPOCH FROM now() - MIN(o.created_at)), 0)::text AS oldest
     FROM generate_series(0, $1::int - 1) AS p(partition)
     LEFT JOIN outbox o ON o.partition = p.partition AND o.sent_at IS NULL
     GROUP BY p.partition ORDER BY p.partition`,
    [PARTITION_COUNT],
  );

  // pg_locks is readable by every role. classid/objsubid = 2 is how two-key
  // advisory locks appear (same predicate as the relays and chaos audits).
  const locks = await db.query<{ live: number; owned: number; max_owners: number }>(
    `SELECT
       (SELECT COUNT(*) FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND objsubid = 2 AND classid = $1::oid)::int AS live,
       (SELECT COUNT(DISTINCT objid) FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND objsubid = 2 AND classid = $2::oid)::int AS owned,
       (SELECT COALESCE(MAX(c), 0) FROM (
          SELECT COUNT(*) AS c FROM pg_locks
          WHERE locktype = 'advisory' AND granted AND objsubid = 2 AND classid = $2::oid
          GROUP BY objid) x)::int AS max_owners`,
    [MEMBER_LOCK_NS, PARTITION_LOCK_NS],
  );

  // I1 as a number a dashboard can show and an alert can watch.
  const sum = await db.query<{ ledger_sum: string }>(
    `SELECT COALESCE(SUM(balance), 0)::text AS ledger_sum FROM accounts`,
  );

  // Projection lag, PER ACCOUNT then summed: how many of each account's
  // entries the projection hasn't applied yet. Not SUM(entry_seq) minus
  // SUM(last_seq): with plain totals, one account behind and another row
  // the ledger doesn't know (test fixtures do this) cancel out, and real lag
  // hides behind a zero. GREATEST(…, 0) keeps one odd row from going negative.
  // Reads one row per account, not the entry history.
  const lag = await db.query<{ lag_entries: string }>(
    `SELECT COALESCE(SUM(GREATEST(a.entry_seq - COALESCE(p.last_seq, 0), 0)), 0)::text AS lag_entries
     FROM accounts a LEFT JOIN projected_accounts p ON p.account_id = a.id`,
  );

  const counters = await db.query<{ name: string; value: string }>(
    `SELECT name, value::text FROM projector_counters ORDER BY name`,
  );

  // Through a SECURITY DEFINER function: the monitor can't read other
  // sessions' transaction columns itself (migration 0008 says why).
  const activity = await db.query<{
    oldest_xact_seconds: number;
    oldest_application: string | null;
    oldest_state: string | null;
    lock_waiters: number;
  }>(`SELECT oldest_xact_seconds, oldest_application, oldest_state, lock_waiters FROM monitor_db_activity()`);

  const l = locks.rows[0]!;
  const a = activity.rows[0]!;
  return {
    backlog: backlog.rows.map((r) => ({
      partition: r.partition,
      unsent: Number(r.unsent),
      oldestAgeSeconds: Number(r.oldest),
    })),
    relaysLive: l.live,
    partitionsOwned: l.owned,
    maxOwnersPerPartition: l.max_owners,
    ledgerSum: BigInt(sum.rows[0]!.ledger_sum),
    projectionLagEntries: BigInt(lag.rows[0]!.lag_entries),
    projectorCounters: Object.fromEntries(counters.rows.map((r) => [r.name, BigInt(r.value)])),
    activity: {
      oldestTransactionSeconds: Number(a.oldest_xact_seconds),
      oldestApplication: a.oldest_application ?? '',
      oldestState: a.oldest_state ?? '',
      lockWaiters: a.lock_waiters,
    },
  };
}
