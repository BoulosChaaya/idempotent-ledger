import { connection } from 'next/server';
import { type AccountRow, getAccounts, getPipelineHealth, getTransfers, type Result } from '../lib/data';
import { cents, count, seconds, time } from '../lib/format';
import { Refresher } from './refresher';

// One read-only page: is money safe, is the pipeline flowing, what just moved.
// Rendered on the server for every request (connection() opts into dynamic
// rendering, so env vars and data are read at request time, not at build).

type Tone = 'ok' | 'warn' | 'bad' | 'off';

function Stat({ label, value, tone, hint }: { label: string; value: string; tone: Tone; hint: string }) {
  return (
    <div className={`stat ${tone}`} title={hint}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      <div className="hint">{hint}</div>
    </div>
  );
}

// Unavailable sources render as such, never as zero: a dead monitor must not
// look like an empty, healthy outbox.
// NaN is Prometheus's answer for a rate over a window with no events (0/0):
// the source is up, there was just nothing to measure, so "idle", not
// "no data" (which means the series is missing, e.g. the process is down).
function stat(r: Result<number | null>, fmt: (n: number | null) => string, tone: (n: number) => Tone): [string, Tone] {
  if (!r.ok) return [`unavailable (${r.error})`, 'off'];
  if (r.value === null) return ['no data', 'off'];
  if (Number.isNaN(r.value)) return ['idle', 'ok'];
  return [fmt(r.value), tone(r.value)];
}

function projectionState(a: AccountRow): { text: string; tone: Tone } {
  // No entries yet: there is nothing to project, so this isn't lag.
  if (a.entry_seq === '0' && a.projected_seq === null) return { text: 'no entries', tone: 'off' };
  if (a.projected_seq === null) return { text: 'not projected yet', tone: 'warn' };
  const behind = BigInt(a.entry_seq) - BigInt(a.projected_seq);
  if (behind === 0n && a.projected_balance === a.balance) return { text: 'in sync', tone: 'ok' };
  if (behind > 0n) return { text: `${behind} behind`, tone: 'warn' };
  return { text: 'MISMATCH', tone: 'bad' };
}

export default async function Page() {
  await connection();
  const [health, accounts, transfers] = await Promise.all([getPipelineHealth(), getAccounts(), getTransfers()]);

  const [sumText, sumTone] = stat(health.ledgerSumCents, (n) => cents(String(n ?? 0)), (n) => (n === 0 ? 'ok' : 'bad'));
  const [alertsText, alertsTone] = stat(health.firingAlerts, count, (n) => (n === 0 ? 'ok' : 'bad'));
  const [ownedText, ownedTone] = stat(health.partitionsOwned, (n) => `${count(n)} / 12`, (n) => (n === 12 ? 'ok' : 'warn'));
  const [unsentText, unsentTone] = stat(health.unsentEvents, count, (n) => (n < 1_000 ? 'ok' : 'warn'));
  const [ageText, ageTone] = stat(health.oldestUnsentSeconds, seconds, (n) => (n < 30 ? 'ok' : 'warn'));
  const [kafkaText, kafkaTone] = stat(health.kafkaLagMessages, count, (n) => (n < 1_000 ? 'ok' : 'warn'));
  const [projText, projTone] = stat(health.projectionLagEntries, count, (n) => (n < 1_000 ? 'ok' : 'warn'));
  const [p95Text, p95Tone] = stat(health.writeToProjectedP95Seconds, seconds, (n) => (n < 5 ? 'ok' : 'warn'));

  return (
    <main>
      <Refresher everyMs={5_000} />
      <header>
        <h1>Ledger</h1>
        <p className="sub">
          Read-only · refreshes every 5 s · numbers from this machine · details in Grafana (127.0.0.1:3001)
        </p>
      </header>

      <section>
        <h2>Money</h2>
        <div className="stats">
          <Stat label="Ledger sum" value={sumText} tone={sumTone} hint="Sum of every balance. Must be 0.00 (I1)." />
          <Stat label="Firing alerts" value={alertsText} tone={alertsTone} hint="Prometheus alert rules firing now." />
        </div>
      </section>

      <section>
        <h2>Pipeline</h2>
        <div className="stats">
          <Stat label="Outbox unsent" value={unsentText} tone={unsentTone} hint="Committed events not yet published." />
          <Stat label="Oldest unsent" value={ageText} tone={ageTone} hint="How long the oldest one has waited." />
          <Stat label="Partitions owned" value={ownedText} tone={ownedTone} hint="Outbox partitions with a live relay." />
          <Stat label="Kafka lag" value={kafkaText} tone={kafkaTone} hint="Messages the projector hasn't consumed." />
          <Stat label="Projection lag" value={projText} tone={projTone} hint="Ledger entries not yet projected." />
          <Stat label="Write → projected p95" value={p95Text} tone={p95Tone} hint="Last minute, end to end. Idle = no transfers in that minute." />
        </div>
      </section>

      <section>
        <h2>Balances</h2>
        {accounts.ok ? (
          <table>
            <thead>
              <tr>
                <th>Account</th>
                <th>Kind</th>
                <th className="num">Ledger</th>
                <th className="num">Projected</th>
                <th>Projection</th>
              </tr>
            </thead>
            <tbody>
              {accounts.value.map((a) => {
                const p = projectionState(a);
                return (
                  <tr key={a.id}>
                    <td>{a.id}</td>
                    <td>{a.kind}</td>
                    <td className="num">{cents(a.balance)}</td>
                    <td className="num">{cents(a.projected_balance)}</td>
                    <td className={`tag ${p.tone}`}>{p.text}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <p className="unavailable">Ledger API unavailable ({accounts.error}).</p>
        )}
        <p className="note">Newest 20 accounts. System accounts go negative by design: money enters the ledger through them.</p>
      </section>

      <section>
        <h2>Recent transfers</h2>
        {transfers.ok ? (
          <table>
            <thead>
              <tr>
                <th>Time (UTC)</th>
                <th>From</th>
                <th>To</th>
                <th className="num">Amount</th>
                <th>Transfer id</th>
              </tr>
            </thead>
            <tbody>
              {transfers.value.map((t) => (
                <tr key={t.id}>
                  <td>{time(t.created_at)}</td>
                  <td>{t.from_account_id}</td>
                  <td>{t.to_account_id}</td>
                  <td className="num">{cents(t.amount)}</td>
                  <td className="mono">{t.id.slice(0, 8)}…</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="unavailable">Ledger API unavailable ({transfers.error}).</p>
        )}
      </section>
    </main>
  );
}
