// Dashboards and alert rules are code, so they get tests like code.
// The failure this catches: a metric renamed in src/ while a panel or an
// alert still queries the old name. Prometheus doesn't error on an unknown
// name; the panel just shows "no data" and the alert silently never fires.
// No database needed.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { newRegistry } from '../src/metrics/metrics.js';

const root = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(root, p), 'utf8');

// Every metric name our code can export.
async function knownMetrics(): Promise<Set<string>> {
  const names = new Set<string>();
  // Node runtime metrics (collectDefaultMetrics), exactly as a process exports them.
  for (const m of await newRegistry('test').getMetricsAsJSON()) names.add(m.name);
  // Our own metrics: every string literal in src/ shaped like one of our names.
  const files = readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  for (const f of files) {
    for (const [, name] of read(join('src', f)).matchAll(/'((?:ledger|relay|projector|monitor|http|db)_[a-z0-9_]+)'/g)) {
      names.add(name!);
    }
  }
  // Histograms export three series per name.
  for (const n of [...names]) for (const suffix of ['_bucket', '_count', '_sum']) names.add(n + suffix);
  // From Prometheus itself, not from us.
  names.add('up');
  names.add('ALERTS');
  return names;
}

// PromQL words that look like identifiers but aren't metrics.
const PROMQL = new Set([
  'sum', 'min', 'max', 'avg', 'count', 'by', 'without', 'on', 'ignoring', 'group_left', 'group_right',
  'rate', 'irate', 'increase', 'histogram_quantile', 'max_over_time', 'min_over_time', 'avg_over_time',
  'vector', 'or', 'and', 'unless', 'abs', 'absent', 'clamp_min', 'clamp_max', 'humanize', 'humanizeDuration',
]);

// Metric names in a PromQL expression: drop label matchers {…}, grouping
// clauses by (…), ranges […], strings and numbers, then what's left.
function metricsIn(expr: string): string[] {
  const stripped = expr
    .replace(/"[^"]*"/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\b(by|without|on|ignoring)\s*\([^)]*\)/g, '')
    .replace(/\[[^\]]*\]/g, '');
  return [...stripped.matchAll(/[A-Za-z_:][A-Za-z0-9_:]*/g)].map((m) => m[0]).filter((w) => !PROMQL.has(w));
}

interface Panel {
  id: number;
  type: string;
  title: string;
  datasource?: { uid: string };
  gridPos: { x: number; w: number };
  targets?: { expr: string }[];
}
const dashboard = JSON.parse(read('observability/grafana/dashboards/ledger-pipeline.json')) as {
  uid: string;
  panels: Panel[];
};
const alertExprs = [...read('observability/prometheus/alerts.yml').matchAll(/^\s+expr:\s*(.+)$/gm)].map((m) => m[1]!);

describe('Grafana dashboard', () => {
  it('queries only metrics the code exports', async () => {
    const known = await knownMetrics();
    const unknown = dashboard.panels
      .flatMap((p) => (p.targets ?? []).map((t) => ({ title: p.title, expr: t.expr })))
      .flatMap(({ title, expr }) => metricsIn(expr).filter((m) => !known.has(m)).map((m) => `${title}: ${m}`));
    expect(unknown).toEqual([]);
  });

  it('uses the provisioned data source, unique ids, and fits the 24-column grid', () => {
    const provisioned = read('observability/grafana/provisioning/datasources/prometheus.yml');
    expect(provisioned).toContain('uid: prometheus');
    const panels = dashboard.panels.filter((p) => p.type !== 'row');
    for (const p of panels) expect(p.datasource?.uid, p.title).toBe('prometheus');
    const ids = dashboard.panels.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of dashboard.panels) expect(p.gridPos.x + p.gridPos.w, p.title).toBeLessThanOrEqual(24);
    expect(dashboard.uid).toBe('ledger-pipeline'); // scripts/metrics-check.sh looks it up by this uid
  });
});

describe('Prometheus alert rules', () => {
  it('watch only metrics the code exports', async () => {
    const known = await knownMetrics();
    expect(alertExprs.length).toBeGreaterThan(0);
    const unknown = alertExprs.flatMap((e) => metricsIn(e).filter((m) => !known.has(m)).map((m) => `${e}: ${m}`));
    expect(unknown).toEqual([]);
  });
});
