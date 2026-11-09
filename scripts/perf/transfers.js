// k6 load test for POST /transfers: OPEN model, one arrival rate per run
// (docs/perf/README.md, decision 0015). Written against k6 v2.3.0; every API
// below was checked in that version's source (constant-arrival-rate config,
// k6/execution, k6/metrics, http params, handleSummary's data shape).
//
// Run through scripts/perf/run.sh, which starts the stack, steps through the
// rates and audits the ledger afterwards. One step by hand:
//   docker compose --profile perf run --rm --no-deps -e RUN_ID=x -e RATE=50 k6 run /scripts/transfers.js
//
// Why open model: the chaos load generator is CLOSED (50 workers, each waits
// for its answer before sending the next), so when the server slows down the
// client slows down with it and the latency it records stays polite. This is
// "coordinated omission". Here requests ARRIVE at a fixed rate whether or not
// earlier ones finished, as real clients do, so a slow server shows up as
// queueing latency and, past capacity, as dropped iterations.

import http from 'k6/http';
import exec from 'k6/execution';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const API = __ENV.API_URL || 'http://api:3000';
const RUN_ID = __ENV.RUN_ID;
const RATE = Number(__ENV.RATE || 50); // transfers started per second
const DURATION = __ENV.DURATION || '60s';
const ACCOUNTS = Number(__ENV.ACCOUNTS || 20);
const FUNDING = 10_000_000; // cents per account: never runs out at these rates
const REPLAY_PCT = Number(__ENV.REPLAY_PCT || 10); // share of transfers re-sent with the same key
// A correct client retries 503 / timeouts with the SAME key. Bounded, and
// gracefulStop below outlasts the worst case (8 × 5 s + backoff), so k6 never
// cuts off an iteration whose transfer may have committed: every transfer in
// the database is then one the client counted, which the audit checks (A3).
const MAX_ATTEMPTS = 8;
const TIMEOUT = '5s';

// Part of every idempotency key, so steps never share keys: "r<rate>" for
// a recorded step, "warmup" for run.sh's unrecorded warm-up step.
const TAG = __ENV.KEY_TAG || `r${RATE}`;

if (!RUN_ID) throw new Error('RUN_ID is required (scripts/perf/run.sh sets it)');

export const options = {
  scenarios: {
    transfers: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      // VUs needed = rate × seconds per iteration. Allow up to 1 s per
      // iteration (each VU is a JS runtime, a few MB on the laptop). Past
      // that, k6 counts dropped_iterations instead of quietly lowering the
      // rate: the system is saturated, and the result says so.
      preAllocatedVUs: Math.max(10, Math.ceil(RATE / 2)),
      maxVUs: Math.max(50, RATE),
      gracefulStop: '90s',
    },
  },
  summaryTrendStats: ['min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
  // Thresholds only on correctness, never on latency: latency is what this
  // test measures, and it's recorded, not graded.
  thresholds: {
    replay_mismatch: ['count==0'],
  },
  // Idempotency keys and amounts go to the API only; k6's anonymous usage
  // report is switched off in compose.yaml (K6_NO_USAGE_REPORT).
};

// Time from the first send to a definitive answer, retries included: what
// the calling service actually waits.
const transferMs = new Trend('transfer_ms', true);
const replayMs = new Trend('replay_ms', true);
const created = new Counter('transfers_created');
const failed = new Counter('transfers_failed'); // no 201: gave up after MAX_ATTEMPTS, or a 4xx
const retries = new Counter('transfer_retries');
const replayMismatch = new Counter('replay_mismatch'); // definitive answer differed: a real bug
const replayUnverified = new Counter('replay_unverified'); // replay itself was shed (503/timeout)

const json = { 'content-type': 'application/json' };

function post(path, body, headers, name) {
  return http.post(`${API}${path}`, JSON.stringify(body), {
    headers: { ...json, ...headers },
    tags: { name },
    timeout: TIMEOUT,
    responseCallback: http.expectedStatuses(201),
  });
}

// Fresh accounts for this step, funded once each. Funding keys follow the
// chaos audit's pattern (scripts/chaos/audit.sh, A3b): <RUN_ID>-fund-...
export function setup() {
  const idOf = (res) => {
    if (res.status !== 201) throw new Error(`create account: HTTP ${res.status}`);
    return JSON.parse(res.body).id;
  };
  const source = idOf(post('/accounts', { kind: 'system' }, {}, 'setup'));
  const customers = [];
  for (let i = 0; i < ACCOUNTS; i++) {
    const id = idOf(post('/accounts', { kind: 'customer' }, {}, 'setup'));
    const res = post(
      '/transfers',
      { from_account_id: Number(source), to_account_id: Number(id), amount: FUNDING },
      { 'idempotency-key': `${RUN_ID}-fund-${TAG}-${i}` },
      'setup',
    );
    if (res.status !== 201) throw new Error(`funding account ${id}: HTTP ${res.status}`);
    customers.push(Number(id));
  }
  return { customers };
}

export default function (data) {
  const n = data.customers.length;
  const a = Math.floor(Math.random() * n);
  const b = (a + 1 + Math.floor(Math.random() * (n - 1))) % n; // never the same account
  const body = { from_account_id: data.customers[a], to_account_id: data.customers[b], amount: 1 + Math.floor(Math.random() * 999) };
  // Unique per step: iterationInTest restarts at 0 in every k6 run.
  const key = `${RUN_ID}-t-${TAG}-${exec.scenario.iterationInTest}`;

  const t0 = Date.now();
  const res = sendWithRetries(body, key, 'POST /transfers');
  transferMs.add(Date.now() - t0);

  if (res.status !== 201) {
    failed.add(1, { status: String(res.status) });
    return;
  }
  created.add(1);

  // The same request again with the same key must replay the stored answer.
  // It's retried like any request: a replay shed with a 503 under overload
  // says nothing about idempotency, so it's counted as unverified, and only
  // a DEFINITIVE answer that differs counts as a mismatch.
  if (Math.random() * 100 < REPLAY_PCT) {
    const t1 = Date.now();
    const again = sendWithRetries(body, key, 'replay');
    replayMs.add(Date.now() - t1);
    if (again.status === 0 || again.status === 503) {
      replayUnverified.add(1);
      return;
    }
    const same = check(again, {
      'replay is 201': (r) => r.status === 201,
      'replay is marked replayed': (r) => r.headers['Idempotent-Replayed'] === 'true',
      'replay body identical': (r) => r.body === res.body,
    });
    if (!same) replayMismatch.add(1);
  }
}

// Retries timeouts, network errors and 503 with the SAME key and jittered
// exponential backoff; returns the last response.
function sendWithRetries(body, key, name) {
  let res;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    res = post('/transfers', body, { 'idempotency-key': key }, name);
    if (res.status !== 0 && res.status !== 503) return res; // definitive answer
    retries.add(1, { cause: res.status === 0 ? 'timeout_or_network' : 'http_503' });
    if (attempt < MAX_ATTEMPTS) sleep(Math.random() * Math.min(2, 0.05 * 2 ** attempt)); // seconds
  }
  return res;
}

const values = (data, name) => data.metrics[name]?.values ?? {};
const ms = (v) => (v === undefined ? null : Math.round(v * 10) / 10);

// One compact result line for scripts/perf/run.sh (prefix K6_RESULT), and a
// short human summary. handleSummary replaces k6's default end-of-test text.
export function handleSummary(data) {
  const t = values(data, 'transfer_ms');
  const r = values(data, 'replay_ms');
  const it = values(data, 'iterations');
  const result = {
    rate_target: RATE,
    duration: DURATION,
    test_run_ms: Math.round(data.state.testRunDurationMs),
    iterations: it.count ?? 0,
    rate_achieved: Math.round((it.rate ?? 0) * 10) / 10,
    dropped_iterations: values(data, 'dropped_iterations').count ?? 0,
    created: values(data, 'transfers_created').count ?? 0,
    failed: values(data, 'transfers_failed').count ?? 0,
    retries: values(data, 'transfer_retries').count ?? 0,
    replays: r.count ?? 0,
    replay_mismatch: values(data, 'replay_mismatch').count ?? 0,
    replay_unverified: values(data, 'replay_unverified').count ?? 0,
    vus_max: values(data, 'vus_max').max ?? null,
    transfer_ms: { p50: ms(t.med), p90: ms(t['p(90)']), p95: ms(t['p(95)']), p99: ms(t['p(99)']), max: ms(t.max) },
    replay_ms: { p50: ms(r.med), p95: ms(r['p(95)']), p99: ms(r['p(99)']) },
  };
  const tm = result.transfer_ms;
  const text =
    `rate ${RATE}/s target, ${result.rate_achieved}/s achieved, ${result.dropped_iterations} dropped\n` +
    `created ${result.created}, failed ${result.failed}, retries ${result.retries}, replays ${result.replays} (mismatches ${result.replay_mismatch}, unverified ${result.replay_unverified})\n` +
    `transfer ms p50 ${tm.p50} / p90 ${tm.p90} / p95 ${tm.p95} / p99 ${tm.p99} / max ${tm.max}\n`;
  return { stdout: `${text}K6_RESULT ${JSON.stringify(result)}\n` };
}
