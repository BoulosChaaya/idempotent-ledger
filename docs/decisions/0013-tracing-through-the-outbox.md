# 0013 — Traces carried through the outbox row and the Kafka header, by hand

- **Choice:**
  - OpenTelemetry (`@opentelemetry/sdk-node` 0.301), with the HTTP and pg instrumentations, exporting OTLP over HTTP straight to Jaeger v2 (`jaegertracing/jaeger:2.23.0`, in-memory).
  - The trace context crosses the outbox and Kafka by hand: the transfer's W3C `traceparent` goes into `outbox.trace_parent`, then into the relay's PRODUCER span, then into the Kafka header, then into the projector's CONSUMER span.
  - The projector's batch transaction is a separate span that **links** to each message.
- **Alternatives:**
  - **Auto-instrumentation only** (`auto-instrumentations-node`). It traces HTTP and SQL, but nothing knows that an outbox row written here is published there. Each transfer would be three disconnected traces. The hand-off through a database row is invisible to every library, which is the whole point of an outbox.
  - **Kafka client instrumentation.** OpenTelemetry's Kafka instrumentation targets KafkaJS, not Confluent's client (decision 0002). It also wouldn't cross the outbox.
  - **A new trace per hop, joined by `event_id` in logs.** That works for grep, not for a trace view: no waterfall, no "where did the 2 s go".
  - **Parenting the projector batch on the first message.** It would put 199 messages' work in the wrong trace. Links are OpenTelemetry's model for fan-in.
  - **An OpenTelemetry Collector between services and Jaeger.** That's the production shape: tail sampling, retries, routing to several backends. Here it's one more container for no behaviour the laptop can show; services export straight to Jaeger.
- **Why:**
  - **The question the pipeline actually raises:** a transfer was slow to project. Was it the outbox wait, the relay, Redpanda, or the projector's batch? Metrics show the totals; one trace shows where this one transfer's time went.
  - **Off costs nothing.** No endpoint means no SDK, and the API calls are no-ops. The Phase 4 chaos numbers stay comparable.
  - **Sampling can't split a trace.** The ratio is a function of the trace id, so every service decides the same way for the same transfer.
- **Security:**
  - The caller's sampling flag is ignored, so a client can't force 100% tracing.
  - Only `traceparent` is propagated: no baggage, which would carry caller data into the outbox and every consumer.
  - Bind values stay out of SQL spans, and spans carry no amounts, account ids or keys.
  - The outbox column has a CHECK constraint for the exact format.
- **Cost:**
  - Tracing adds a few spans per transfer: 1 HTTP span, `ledger.transfer` and about 13 SQL spans in the API, then 2 relay and 2 projector spans.
  - At 100% sampling under chaos load, that's thousands of spans a second, which is why OBSERVE runs sample 5%.
  - `trace_parent` adds 55 bytes per outbox row when tracing is on.

References: https://www.w3.org/TR/trace-context/ · https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/ · https://opentelemetry.io/docs/concepts/sampling/ · https://www.jaegertracing.io/docs/latest/ · https://microservices.io/patterns/data/transactional-outbox.html
