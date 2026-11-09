import 'server-only';

// Everything the page shows, fetched on the SERVER at request time. The
// browser never talks to the ledger API or Prometheus: only this Next server
// can reach them, over the Compose network (a backend-for-frontend). The
// `server-only` import makes the build fail if this file is ever pulled into
// a client component, where it would leak internal URLs into the bundle.

// Read per request (the page calls connection() first), so one image works
// with any address. Defaults are the Compose service names.
const apiUrl = (): string => process.env.LEDGER_API_URL ?? 'http://api:3000';
const prometheusUrl = (): string => process.env.PROMETHEUS_URL ?? 'http://prometheus:9090';

// Each source gets 2 s. A dead dependency shows as "unavailable" on its own
// panel; it never blocks the page or takes the other panels down with it.
const TIMEOUT_MS = 2_000;

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

async function getJson<T>(url: string): Promise<Result<T>> {
  try {
    // no-store: every refresh is a fresh read (Next.js 16 doesn't cache fetch
    // by default; stated anyway so a config change can't silently cache money).
    const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true, value: (await res.json()) as T };
  } catch (err) {
    return { ok: false, error: err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : 'unreachable' };
  }
}

// ---- ledger API --------------------------------------------------------

export interface AccountRow {
  id: string;
  kind: 'customer' | 'system';
  balance: string;
  entry_seq: string;
  projected_balance: string | null;
  projected_seq: string | null;
}

export interface TransferRow {
  id: string;
  from_account_id: string;
  to_account_id: string;
  amount: string;
  created_at: string;
}

export const getAccounts = (): Promise<Result<AccountRow[]>> => getJson(`${apiUrl()}/accounts?limit=20`);
export const getTransfers = (): Promise<Result<TransferRow[]>> => getJson(`${apiUrl()}/transfers?limit=20`);

// ---- Prometheus (computed by the monitor, decision 0011) -------------------

interface PromResponse {
  status: string;
  data: { result: { metric: Record<string, string>; value: [number, string] }[] };
}

// One number from an instant query, or null when the series is absent (for
// example the monitor can't reach Kafka, so it dropped that series). NaN is
// passed through: it's Prometheus's answer for a ratio over an empty window,
// and the page shows it as "idle", not as missing.
async function promScalar(query: string): Promise<Result<number | null>> {
  const r = await getJson<PromResponse>(`${prometheusUrl()}/api/v1/query?query=${encodeURIComponent(query)}`);
  if (!r.ok) return r;
  if (r.value.status !== 'success') return { ok: false, error: 'query failed' };
  const first = r.value.data.result[0];
  if (!first) return { ok: true, value: null };
  const n = Number(first.value[1]);
  if (Number.isNaN(n)) return { ok: true, value: Number.NaN };
  return { ok: true, value: Number.isFinite(n) ? n : null };
}

export interface PipelineHealth {
  unsentEvents: Result<number | null>;
  oldestUnsentSeconds: Result<number | null>;
  kafkaLagMessages: Result<number | null>;
  projectionLagEntries: Result<number | null>;
  writeToProjectedP95Seconds: Result<number | null>;
  partitionsOwned: Result<number | null>;
  ledgerSumCents: Result<number | null>;
  firingAlerts: Result<number | null>;
}

// The same queries as the Grafana dashboard's panels (observability/grafana).
export async function getPipelineHealth(): Promise<PipelineHealth> {
  const [
    unsentEvents,
    oldestUnsentSeconds,
    kafkaLagMessages,
    projectionLagEntries,
    writeToProjectedP95Seconds,
    partitionsOwned,
    ledgerSumCents,
    firingAlerts,
  ] = await Promise.all([
    promScalar('sum(ledger_outbox_unsent_events)'),
    promScalar('max(ledger_outbox_oldest_unsent_age_seconds)'),
    promScalar('sum(ledger_projector_kafka_lag_messages)'),
    promScalar('ledger_projection_lag_entries'),
    promScalar('histogram_quantile(0.95, sum by (le) (rate(projector_event_lag_seconds_bucket[1m])))'),
    promScalar('ledger_partitions_owned'),
    promScalar('ledger_balance_sum_cents'),
    promScalar('count(ALERTS{alertstate="firing"}) or vector(0)'),
  ]);
  return {
    unsentEvents,
    oldestUnsentSeconds,
    kafkaLagMessages,
    projectionLagEntries,
    writeToProjectedP95Seconds,
    partitionsOwned,
    ledgerSumCents,
    firingAlerts,
  };
}
