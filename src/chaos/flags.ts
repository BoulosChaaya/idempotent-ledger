// Chaos flags: deliberate faults for chaos scenarios (scripts/chaos/), OFF by
// default. Each one switches on exactly one failure from docs/design.md so a
// scenario can show what breaks without the handler, or force a rare timing.
// Every flag that's set is logged loudly at startup. Never set them outside a
// chaos run.

export const chaos = {
  // F1: lock accounts from→to instead of sorted by ID, to show the deadlock.
  unsortedLocks: process.env.CHAOS_LOCK_ORDER === 'from_to',
  // F8: a relay exits right after publishing its Nth batch, before marking it.
  crashAfterPublishBatch: Number(process.env.CHAOS_CRASH_AFTER_PUBLISH || 0),
  // F10: a relay doesn't LISTEN, so only the polling fallback wakes it.
  noListen: process.env.CHAOS_NO_LISTEN === '1',
};

export function announceChaos(service: string): void {
  const on = Object.entries(chaos).filter(([, v]) => v !== false && v !== 0);
  if (on.length > 0) {
    console.warn(JSON.stringify({ t: new Date().toISOString(), svc: service, event: 'CHAOS_FLAGS_ON', flags: Object.fromEntries(on) }));
  }
}
