// All runtime config comes from environment variables (12-factor).
// Missing required values crash at startup, not on the first request.

export interface Config {
  databaseUrl: string;
  dbPoolMax: number;
  dbPoolAcquireTimeoutMs: number;
  port: number;
  metricsPort: number;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return n;
}

export function loadConfig(): Config {
  return {
    databaseUrl: required('DATABASE_URL'),
    dbPoolMax: positiveInt('DB_POOL_MAX', 10),
    // Max wait for a free pooled connection before answering 503 (design F12).
    dbPoolAcquireTimeoutMs: positiveInt('DB_POOL_ACQUIRE_TIMEOUT_MS', 2_000),
    port: positiveInt('PORT', 3000),
    // Prometheus scrape port, internal to the Compose network only.
    metricsPort: positiveInt('METRICS_PORT', 9464),
  };
}
