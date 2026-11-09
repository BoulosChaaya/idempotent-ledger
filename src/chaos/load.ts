// Chaos load generator: N concurrent "client" workers sending transfers over
// HTTP and retrying the way a correct client must (plan: "50 concurrent
// transfer workers, each retrying some requests with the same idempotency key").
//
//   - timeout, network error or 503 → retry the SAME key with jittered backoff
//   - after a definitive answer, DUP_RETRY_PCT of requests are sent again with
//     the same key to check the replay is byte-identical (F3)
//   - DUPES_IN_FLIGHT > 1 sends each new request that many times at once (F4)
//
// Prints progress lines, then one final JSON report line (prefix "REPORT ").
// The audit (scripts/chaos/audit.sh) checks the report against the database.
//
// Stops at DURATION_S, or earlier on SIGTERM / SIGINT (`docker stop`, used by
// the game day): workers finish the request they're on, retries included, and
// start no new one, so the report still counts every key the client sent.
//
// Run inside Compose: docker compose --profile chaos run --rm load

const env = (name: string, fallback: string): string => process.env[name] || fallback;
const num = (name: string, fallback: number): number => Number(env(name, String(fallback)));

const API = env('API_URL', 'http://api:3000');
const RUN_ID = env('RUN_ID', `run${Date.now()}`);
const ACCOUNTS = num('ACCOUNTS', 20);
const WORKERS = num('WORKERS', 50);
const DURATION_S = num('DURATION_S', 60);
const TIMEOUT_MS = num('TIMEOUT_MS', 2_000);
const DUP_RETRY_PCT = num('DUP_RETRY_PCT', 10);
const DUPES_IN_FLIGHT = num('DUPES_IN_FLIGHT', 1);
const MAX_ATTEMPTS = num('MAX_ATTEMPTS', 200); // ~minutes of retrying: outlasts any scenario's outage
const FUNDING = num('FUNDING', 10_000_000); // cents per account; F02 sets it low to force 409 races
// F3: a short timeout on the FIRST attempt only, so the server often commits
// a transfer whose response the client never sees; retries use TIMEOUT_MS.
const FIRST_ATTEMPT_TIMEOUT_MS = num('FIRST_ATTEMPT_TIMEOUT_MS', TIMEOUT_MS);
// Pause per worker between transfers (0 = as fast as answers come back). The
// game day uses a light, steady load: WORKERS=4, PACE_MS=200 is ~20/s.
const PACE_MS = num('PACE_MS', 0);

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.log(`load ${RUN_ID}: ${signal}, finishing in-flight requests`);
  });
}

interface Reply {
  status: number; // 0 = timeout / network error
  body: string;
  cause?: string;
}

const report = {
  run_id: RUN_ID,
  config: { ACCOUNTS, WORKERS, DURATION_S, PACE_MS, TIMEOUT_MS, FIRST_ATTEMPT_TIMEOUT_MS, DUP_RETRY_PCT, DUPES_IN_FLIGHT, FUNDING },
  accounts: [] as number[],
  keys_sent: 0,
  final: {} as Record<string, number>, // final status per key → count
  retries: {} as Record<string, number>, // cause → count
  replays_checked: 0,
  replay_mismatch: 0,
  dupes_in_flight_mismatch: 0,
  gave_up: 0,
  unexpected: [] as string[],
  latency_ms: { p50: 0, p95: 0, p99: 0, max: 0 },
  wall_s: 0,
};
const latencies: number[] = [];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const jitter = (attempt: number): number => Math.random() * Math.min(2_000, 50 * 2 ** attempt);
const bump = (m: Record<string, number>, k: string): void => {
  m[k] = (m[k] ?? 0) + 1;
};

async function send(path: string, body: unknown, key?: string, timeoutMs = TIMEOUT_MS): Promise<Reply> {
  const started = performance.now();
  try {
    const res = await fetch(API + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    latencies.push(performance.now() - started);
    return { status: res.status, body: text };
  } catch (err) {
    const e = err as Error;
    return { status: 0, body: '', cause: e.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

// Send until a definitive answer. A timeout or network error may still have
// been applied on the server: that's exactly why the retry reuses the key.
async function sendUntilDefinitive(path: string, body: unknown, key?: string): Promise<Reply | undefined> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const r = await send(path, body, key, attempt === 0 ? FIRST_ATTEMPT_TIMEOUT_MS : TIMEOUT_MS);
    if (r.status !== 0 && r.status !== 503) return r;
    bump(report.retries, r.status === 503 ? '503' : r.cause!);
    await sleep(jitter(Math.min(attempt, 6)));
  }
  return undefined;
}

async function setup(): Promise<{ source: number; accounts: number[] }> {
  const create = async (kind: string): Promise<number> => {
    const r = await sendUntilDefinitive('/accounts', { kind });
    if (r?.status !== 201) throw new Error(`create account failed: ${r?.status} ${r?.body}`);
    return Number((JSON.parse(r.body) as { id: string }).id);
  };
  const source = await create('system');
  const accounts: number[] = [];
  for (let i = 0; i < ACCOUNTS; i++) {
    const id = await create('customer');
    const r = await sendUntilDefinitive(
      '/transfers',
      { from_account_id: source, to_account_id: id, amount: FUNDING },
      `${RUN_ID}-fund-${i}`,
    );
    if (r?.status !== 201) throw new Error(`funding failed: ${r?.status} ${r?.body}`);
    accounts.push(id);
  }
  return { source, accounts };
}

async function worker(w: number, accounts: number[], deadline: number): Promise<void> {
  for (let n = 0; !stopping && Date.now() < deadline; n++) {
    if (n > 0 && PACE_MS > 0) {
      await sleep(PACE_MS);
      if (stopping || Date.now() >= deadline) break;
    }
    const from = accounts[Math.floor(Math.random() * accounts.length)]!;
    let to = from;
    while (to === from) to = accounts[Math.floor(Math.random() * accounts.length)]!;
    const body = { from_account_id: from, to_account_id: to, amount: 1 + Math.floor(Math.random() * 1_000) };
    const key = `${RUN_ID}-t-${w}-${n}`;
    report.keys_sent++;

    // F4: the same new request several times at once.
    const replies = await Promise.all(
      Array.from({ length: Math.max(1, DUPES_IN_FLIGHT) }, () => sendUntilDefinitive('/transfers', body, key)),
    );
    const first = replies[0];
    if (!first || replies.some((r) => !r)) {
      report.gave_up++;
      continue;
    }
    if (replies.some((r) => r!.status !== first.status || r!.body !== first.body)) report.dupes_in_flight_mismatch++;
    bump(report.final, String(first.status));
    if (![201, 409].includes(first.status)) report.unexpected.push(`${key}: ${first.status} ${first.body.slice(0, 200)}`);

    // F3: the client "lost" the answer and asks again with the same key.
    if (Math.random() * 100 < DUP_RETRY_PCT) {
      const again = await sendUntilDefinitive('/transfers', body, key);
      report.replays_checked++;
      if (!again || again.status !== first.status || again.body !== first.body) report.replay_mismatch++;
    }
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!);
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log(`load ${RUN_ID}: setting up ${ACCOUNTS} funded accounts at ${API}`);
  const { accounts } = await setup();
  report.accounts = accounts;

  console.log(`load ${RUN_ID}: ${WORKERS} workers for ${DURATION_S}s`);
  const deadline = Date.now() + DURATION_S * 1_000;
  const progress = setInterval(() => {
    console.log(`load ${RUN_ID}: sent ${report.keys_sent}, final ${JSON.stringify(report.final)}, retries ${JSON.stringify(report.retries)}`);
  }, 5_000);
  await Promise.all(Array.from({ length: WORKERS }, (_, w) => worker(w, accounts, deadline)));
  clearInterval(progress);

  latencies.sort((a, b) => a - b);
  report.latency_ms = {
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
    max: Math.round(latencies.at(-1) ?? 0),
  };
  report.wall_s = Math.round((Date.now() - t0) / 1_000);
  console.log(`REPORT ${JSON.stringify(report)}`);

  // Client-side checks fail the run here; database-side checks are the audit's job.
  const clientOk = report.replay_mismatch === 0 && report.dupes_in_flight_mismatch === 0 && report.unexpected.length === 0 && report.gave_up === 0;
  process.exit(clientOk ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(2);
});
