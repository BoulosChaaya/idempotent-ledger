// Money arrives as a decimal string of cents (decision 0001: BIGINT minor
// units, never floats). Formatted with BigInt so no amount is ever rounded.
export function cents(value: string | null): string {
  if (value === null) return '—';
  const n = BigInt(value);
  const sign = n < 0n ? '-' : '';
  const abs = n < 0n ? -n : n;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${sign}${whole}.${frac}`;
}

export function seconds(value: number | null): string {
  if (value === null) return '—';
  if (value < 1) return `${Math.round(value * 1000)} ms`;
  return `${value.toFixed(1)} s`;
}

export function count(value: number | null): string {
  return value === null ? '—' : Math.round(value).toLocaleString('en-US');
}

export function time(iso: string): string {
  // Fixed format and zone, so server render and any later client render agree.
  return new Date(iso).toISOString().slice(11, 19) + 'Z';
}
