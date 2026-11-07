// Outbox partitioning constants shared by relays and tests (outbox-design.md §3).

// Must match the "% 12" in migration 0003's generated column.
export const PARTITION_COUNT = 12;

// Two-key advisory locks: (namespace, key). Namespaces keep these locks from
// colliding with any other advisory lock in the database. Arbitrary but fixed.
export const PARTITION_LOCK_NS = 734_251; // key = partition number
export const MEMBER_LOCK_NS = 734_252; // key = the relay session's backend pid

// Each live relay's fair share, rounded up so the shares always cover all partitions.
export function fairShare(liveRelays: number): number {
  return Math.ceil(PARTITION_COUNT / Math.max(1, liveRelays));
}

// SQL predicate: "this session currently holds the lock for partition $n".
// A two-key advisory lock shows in pg_locks with classid = key1, objid = key2,
// objsubid = 2. Used as a fence on every relay read and mark (outbox-design.md §4).
export const holdsPartitionLock = (param: string): string => `EXISTS (
  SELECT 1 FROM pg_locks l
  WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2
    AND l.pid = pg_backend_pid()
    AND l.classid = ${PARTITION_LOCK_NS}::oid
    AND l.objid = (${param})::int::oid
)`;
