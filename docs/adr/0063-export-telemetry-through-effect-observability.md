# Export telemetry through Effect observability

- Status: Accepted
- Date: 2026-10-16

## Context

`@kitman/core/observability` kept its own metric store, Prometheus renderer, span ring, log ring and exporter. The exporter sent a custom `run-observability.v1` JSON snapshot on every span end and every log. That snapshot held up to 100 spans, 100 logs and every metric series, and it was redacted and hashed each time. No collector reads that format, and the cost grew with the ring: one span, two metrics and one log cost about 15 ms in the worker. Effect 4 already has a metric registry, a tracer, loggers, OTLP exporters and a Prometheus renderer.

## Decision

- **`Telemetry` stays the one way to record telemetry.** It still bounds metric labels, series, span attributes and events, and it still redacts. Behind those checks it uses Effect:
  - Metrics are Effect `Metric`s in an Effect `MetricRegistry`. The process services share one registry.
  - `/v1/metrics` renders through `PrometheusMetrics`. Metric names, help text, labels and buckets are unchanged.
  - Spans come from the Effect `Tracer`.
  - Logs go to the Effect loggers.
- **`layerProcessTelemetryExport(serviceName)` exports a process's telemetry while the layer is alive.**
  - With `OTEL_EXPORTER_OTLP_ENDPOINT` set, spans, logs and the process metric registry go to that collector over OTLP/HTTP JSON.
  - Without it, logs are written to stdout as JSON lines, and spans and metrics stay in the process.
  - The API provides the layer when API telemetry is on. The worker always provides it.
  - The layer also gives its tracer and loggers to the effects it is provided to. A process's own `Effect.log` calls therefore go to the same place as `Telemetry` logs. The API's former hand-written console log lines are Effect logs now. With API telemetry off, the API writes only Error-level logs, as JSON lines to stdout, so a refused Runner call (`runner_rpc_failed`, `runner_rpc_defect`) reaches the container's log (KIT-217).
- **The W3C `traceparent` and `x-request-id` contract does not change.** Effect spans continue the incoming trace.

## Consequences

- The custom exporter, `KITMAN_TELEMETRY_EXPORTER_URL`, the log ring and the `run-observability.v1` snapshot record are gone.
- Exported logs are one JSON line per log, or OTLP log records. Before, each log or span end wrote the whole snapshot.
- One span, two metrics and one log now cost about 47 µs with JSON log export, against about 14.7 ms before.
- A failed span exports only the error's name as its status, never the error message.
- `Telemetry.snapshot()` still returns the retained spans and the metric series, for tests and diagnostics.

## Not doing

- Moving the call sites to `Effect.withSpan` and `Metric.update`. Most of them are Elysia hooks and class methods outside a fiber, and the bounds and redaction must apply to every one of them.
