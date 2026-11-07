# 0002 — Kafka client: @confluentinc/kafka-javascript

- **Choice:** Confluent's official Node client (librdkafka underneath, KafkaJS-style API).
- **Alternative:** KafkaJS (pure JS, simpler install).
- **Why:** KafkaJS is effectively unmaintained; Redpanda validates confluent-kafka-javascript, and librdkafka gives a mature idempotent producer. Cost: a native dependency, so the Docker image uses Debian (glibc), not Alpine.

Reference: https://docs.redpanda.com/streaming/25.2/develop/kafka-clients/
