# 0016: One cause, several alerts: name the cause in the symptom alerts

**Status:** accepted (fix 5, game day 1 round 3)
**Context:** observability-design.md §5 (alerts), decision 0010 (Prometheus)

## The problem

In game day 1, round 3, Redpanda was stopped, and four alerts fired over about 90 s:

| Alert | What it is |
|---|---|
| TargetDown `redpanda:9644` | the cause |
| MonitorSourceDown `kafka` | the cause, seen by the monitor |
| OutboxStalled | a symptom |
| ProjectionLagging | a symptom |

Someone paged by OutboxStalled alone would have to work out that Kafka was the cause. Game day 2 showed the same pattern twice more: ProjectionLagging behind a stopped projector, and TransfersRetryable behind a forgotten lock.

## Options

1. **Alertmanager with inhibition rules.** This is the standard production answer. Alertmanager groups alerts and suppresses symptoms while their cause fires, for example:
   ```yaml
   inhibit_rules:
     - source_matchers: [alertname="TargetDown", job="redpanda"]
       target_matchers: [alertname=~"OutboxStalled|ProjectionLagging"]
     - source_matchers: [alertname="WritesBlockedByOpenTransaction"]
       target_matchers: [alertname="TransfersRetryable"]
     - source_matchers: [alertname="TargetDown", job="projector"]
       target_matchers: [alertname="ProjectionLagging"]
   ```
   It only acts on *notifications*, though. Prometheus's Alerts page still lists every alert. And this stack has no receiver: nothing pages anyone (observability-design §5). Here, Alertmanager would be one more container on an 8 GB laptop, showing the same alerts in a second UI.
2. **Suppress in the rules themselves** (`... unless on() up{job="redpanda"} == 0`). No new component, but each rule becomes coupled to every cause it could have, and a symptom disappears entirely. During a real incident, the symptom's size (how far behind, how many 503s) is information you want.
3. **Keep every alert, and make each symptom alert name its likely causes.** Each symptom alert carries a `likely_causes` annotation, which Prometheus shows next to it on the Alerts page. The text names the alerts to look for and the game day round where that pattern was seen.

## Decision

**Option 3, now.** OutboxStalled, ProjectionLagging, TransfersRetryable and PartitionsUnowned each carry `likely_causes`. Nothing is hidden, and an alert read on its own points at its cause.

**Option 1 when there's a receiver.** The inhibition rules above are the starting point. Add Alertmanager when alerts actually page someone, because that's when suppressing a symptom saves a person something.

## Consequences

- The `likely_causes` text has to stay true. Each one cites the game day round that showed it, and a new cause found later gets added to the alert it explains.
- Inhibition is still not in place. If paging is ever added, it comes with Alertmanager and these rules.
