import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientError from 'effect/http/HttpClientError'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Metric from 'effect/Metric'
import { Otlp, PrometheusMetrics } from 'effect/observability'
import * as Option from 'effect/Option'
import * as Tracer from 'effect/Tracer'
import type { JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'
import { redactDurableSurface } from './redaction'

/**
 * Shared telemetry contract for the control plane and customer-managed runners.
 *
 * `Telemetry` is the bounded, redacting front of Effect's own observability: metrics live in an Effect metric
 * registry and render through `PrometheusMetrics`, spans come from the Effect `Tracer`, and logs go to the Effect
 * loggers. A process exports all three over OTLP through {@link layerProcessTelemetryExport}.
 */

export const TraceparentHeader = 'traceparent' as const

export const RequestIdHeader = 'x-request-id' as const

const MaxTelemetryTextLength = 240

const MaxMetricSeries = 1_000

const MaxTelemetrySpans = 10_000

const MaxSpanAttributes = 64

const MaxSpanEvents = 32

const MaxSpanEventAttributes = 16

const MaxTelemetryServices = 32

const MaxTrustedRouteSegments = 8

/**
 * Only route families registered here may become HTTP metric labels. Unknown
 * paths intentionally collapse to `/unknown`; path-derived values never reach
 * the metrics registry.
 */
export const TrustedRoutePrefixes: readonly string[] = [
  '/.well-known',
  '/v1/a2a',
  '/v1/runners',
  '/v1/auth',
  '/v1/change-requests',
  '/v1/context-feedback',
  '/v1/context-packs',
  '/v1/data-lifecycle',
  '/v1/decisions',
  '/v1/deliveries',
  '/v1/evidence',
  '/v1/health',
  '/v1/hosted-mcp',
  '/v1/kits',
  '/v1/live',
  '/v1/live-token',
  '/v1/me',
  '/v1/mcp',
  '/v1/memories',
  '/v1/metrics',
  '/v1/operations',
  '/v1/teams',
  '/v1/redaction-findings',
  '/v1/repo-bindings',
  '/v1/runner-profiles',
  '/v1/schedules',
  '/v1/sessions',
  '/v1/tasks',
  '/v1/events',
  '/v1/loops',
  '/v1/workspaces'
] as const

export type TraceContext = {
  readonly traceId: string
  readonly spanId: string
  readonly traceFlags: string
  readonly traceState?: string
}

type SpanStatus = 'unset' | 'ok' | 'error'

type TelemetryAttributeValue = string | number | boolean

type TelemetryAttributes = Readonly<{ readonly [key: string]: JsonValue }>

type TelemetryLabelInput = Readonly<{ readonly [key: string]: JsonValue }>

type SpanRecord = {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string
  readonly name: string
  readonly serviceName: string
  readonly startTimeUnixMs: number
  readonly endTimeUnixMs: number
  readonly status: SpanStatus
  readonly attributes: Readonly<Record<string, TelemetryAttributeValue>>
  readonly events: readonly SpanEvent[]
}

type SpanEvent = {
  readonly name: string
  readonly timeUnixMs: number
  readonly attributes: Readonly<Record<string, TelemetryAttributeValue>>
}

type MetricType = 'counter' | 'gauge' | 'histogram'

type MetricDefinition = {
  readonly name: string
  readonly help: string
  readonly type: MetricType
  readonly labelNames: readonly string[]
  readonly maxSeries?: number
  readonly buckets?: readonly number[]
}

type MetricSeriesSnapshot = {
  readonly name: string
  readonly type: MetricType
  readonly labels: Readonly<Record<string, string>>
  readonly value?: number
  readonly count?: number
  readonly sum?: number
  readonly buckets?: Readonly<Record<string, number>>
}

type TelemetrySnapshot = {
  readonly serviceName: string
  readonly spans: readonly SpanRecord[]
  readonly metrics: {
    readonly series: readonly MetricSeriesSnapshot[]
    readonly seriesCount: number
  }
}

export const MetricDefinitions: readonly MetricDefinition[] = [
  {
    name: 'http_requests_total',
    help: 'Total HTTP/API requests by bounded operation and status class.',
    type: 'counter',
    labelNames: ['service', 'transport', 'operation', 'method', 'status_class']
  },
  {
    name: 'http_request_duration_seconds',
    help: 'HTTP/API request duration in seconds.',
    type: 'histogram',
    labelNames: ['service', 'transport', 'operation', 'method', 'status_class']
  },
  {
    name: 'workflow_dispatch_total',
    help: 'Loop dispatcher outcomes.',
    type: 'counter',
    labelNames: ['service', 'operation', 'outcome']
  },
  {
    name: 'schedule_host_tick_total',
    help: 'Schedule host tick outcomes.',
    type: 'counter',
    labelNames: ['service', 'outcome']
  },
  {
    name: 'schedule_host_schedule_checked_total',
    help: 'Schedules evaluated by the durable schedule host.',
    type: 'counter',
    labelNames: ['service']
  },
  {
    name: 'schedule_host_run_admitted_total',
    help: 'Runs admitted by the durable schedule host.',
    type: 'counter',
    labelNames: ['service']
  },
  {
    name: 'workflow_duration_seconds',
    help: 'Loop execution duration in seconds.',
    type: 'histogram',
    labelNames: ['service', 'workflow_kind', 'outcome']
  },
  {
    name: 'workunit_claim_total',
    help: 'WorkUnit claim outcomes.',
    type: 'counter',
    labelNames: ['service', 'kind', 'outcome']
  },
  {
    name: 'workunit_lease_expiry_total',
    help: 'WorkUnit lease expiry and fence outcomes.',
    type: 'counter',
    labelNames: ['service', 'kind', 'reason_code']
  },
  {
    name: 'runner_heartbeat_total',
    help: 'Runner and replica heartbeat outcomes.',
    type: 'counter',
    labelNames: ['service', 'scope', 'outcome']
  },
  {
    name: 'runner_workunit_total',
    help: 'Runner WorkUnit execution outcomes.',
    type: 'counter',
    labelNames: ['service', 'kind', 'outcome']
  },
  {
    name: 'runner_phase_duration_seconds',
    help: 'Runner phase duration by bounded execution phase and outcome.',
    type: 'histogram',
    labelNames: ['service', 'phase', 'outcome']
  },
  {
    name: 'runner_queue_age_seconds',
    help: 'Age of queued runner work before observation or claim.',
    type: 'histogram',
    labelNames: ['service', 'kind']
  },
  {
    name: 'provider_delivery_total',
    help: 'Provider delivery and reconciliation outcomes.',
    type: 'counter',
    labelNames: ['service', 'provider_path', 'operation', 'outcome']
  },
  {
    name: 'provider_delivery_duration_seconds',
    help: 'Provider delivery and reconciliation duration in seconds.',
    type: 'histogram',
    labelNames: ['service', 'provider_path', 'operation', 'outcome']
  },
  {
    name: 'change_request_activity_latency_seconds',
    help: 'Webhook receipt to durable Task activity latency for provider change requests.',
    type: 'histogram',
    labelNames: ['service', 'provider', 'outcome'],
    buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60]
  },
  {
    name: 'team_policy_kit_convergence_total',
    help: 'Team policy Kit convergence outcomes.',
    type: 'counter',
    labelNames: ['service', 'operation', 'outcome', 'retry']
  },
  {
    name: 'workspace_policy_kit_operations_total',
    help: 'Workspace policy Kit mutation, backfill, conflict, retry, and readiness outcomes.',
    type: 'counter',
    labelNames: ['service', 'operation', 'outcome', 'retry']
  },
  {
    name: 'projection_lag_seconds',
    help: 'Commit-to-projection acknowledgement lag in seconds.',
    type: 'gauge',
    labelNames: ['service', 'projection']
  },
  {
    name: 'telemetry_overflow_total',
    help: 'Telemetry observations rejected or collapsed by safety bounds.',
    type: 'counter',
    labelNames: ['service', 'signal', 'reason']
  },
  {
    name: 'transition_durability_bad_total',
    help: 'Accepted transitions missing atomic state, event, or outbox evidence.',
    type: 'counter',
    labelNames: ['service', 'reason_code']
  },
  {
    name: 'live_replay_bad_total',
    help: 'Live replay or delivery failures requiring resynchronization.',
    type: 'counter',
    labelNames: ['service', 'reason_code']
  },
  {
    name: 'live_replay_legacy_rows_skipped_total',
    help: 'Stored events passed over in a replay because the browser contract does not know them.',
    type: 'counter',
    labelNames: ['service', 'reason_code']
  },
  {
    name: 'live_fanout_notify_failed_total',
    help: 'Durable live-event fanout notifications that failed before subscriber delivery.',
    type: 'counter',
    labelNames: ['service', 'channel']
  },
  {
    name: 'live_fanout_recovery_failed_total',
    help: 'Live subscription fanout recovery attempts that could not resume delivery.',
    type: 'counter',
    labelNames: ['service', 'kind', 'transient']
  },
  {
    name: 'live_presence_fanout_notify_failed_total',
    help: 'Ephemeral presence fanout notifications that failed before subscriber delivery.',
    type: 'counter',
    labelNames: ['service', 'channel']
  },
  {
    name: 'live_presence_degraded_total',
    help: 'Presence delivery degradations that required bounded fallback behavior.',
    type: 'counter',
    labelNames: ['service', 'reason']
  },
  {
    name: 'redaction_findings_total',
    help: 'Durable-surface redaction findings or scanner failures.',
    type: 'counter',
    labelNames: ['service', 'classification', 'surface']
  },
  {
    name: 'runner_capacity_saturation_ratio',
    help: 'Usable runner capacity saturation ratio.',
    type: 'gauge',
    labelNames: ['service', 'profile']
  },
  {
    name: 'runner_fence_failures_total',
    help: 'Runner or replica stale-fence and cleanup failures.',
    type: 'counter',
    labelNames: ['service', 'reason_code']
  },
  {
    name: 'provider_delivery_unknown_total',
    help: 'Provider effects requiring read-only reconciliation or manual disposition.',
    type: 'counter',
    labelNames: ['service', 'provider_path', 'operation']
  },
  {
    name: 'certification_evidence_invalid_total',
    help: 'Certification evidence or contract digest validation failures.',
    type: 'counter',
    labelNames: ['service', 'reason_code']
  },
  {
    name: 'compression_bytes_in_total',
    help: 'Bytes given to compress or decompress.',
    type: 'counter',
    labelNames: ['service', 'format', 'operation']
  },
  {
    name: 'compression_bytes_out_total',
    help: 'Bytes compress or decompress produced.',
    type: 'counter',
    labelNames: ['service', 'format', 'operation']
  },
  {
    name: 'compression_duration_seconds',
    help: 'Time one compress or decompress call took, in seconds.',
    type: 'histogram',
    labelNames: ['service', 'format', 'operation'],
    buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10]
  },
  {
    name: 'compression_ratio',
    help: 'Uncompressed bytes per compressed byte of one compress or decompress call.',
    type: 'histogram',
    labelNames: ['service', 'format', 'operation'],
    buckets: [1, 1.5, 2, 3, 5, 10, 20, 50, 100]
  }
] as const

const metricDefinitions = new Map(MetricDefinitions.map(definition => [definition.name, definition]))

/** Histogram bucket upper bounds; Effect adds the `+Inf` bucket. */
const defaultBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const

const safeKeyPattern = /^[a-zA-Z][a-zA-Z0-9_.-]{0,119}$/u

const sensitiveKeyPattern =
  /(?:secret|token|password|credential|authorization|cookie|private.?key|api.?key|raw|payload|transcript|prompt|source|diff|stdout|stderr|path|url|uri)/iu

const identifierValuePattern = /(?:^|[._-])(?:id|uuid|email|user|account|request|cursor)(?:$|[._-])/iu

const traceIdPattern = /^[a-f0-9]{32}$/u

const spanIdPattern = /^[a-f0-9]{16}$/u

const traceFlagsPattern = /^[a-f0-9]{2}$/u

let telemetrySequence = 0

function isSensitiveTelemetryKey(key: string): boolean {
  return sensitiveKeyPattern.test(key) && key !== 'provider_path' && key !== 'provider.path'
}

export function parseTraceparent(value: string | undefined | null): TraceContext | undefined {
  if (!RuntimeType.isString(value)) return undefined
  const parts = value.trim().split('-')

  if (parts.length !== 4 || parts[0] !== '00') return undefined
  const [, traceId, spanId, traceFlags] = parts

  if (
    traceId === undefined ||
    spanId === undefined ||
    traceFlags === undefined ||
    !traceIdPattern.test(traceId) ||
    !spanIdPattern.test(spanId) ||
    !traceFlagsPattern.test(traceFlags) ||
    /^0+$/u.test(traceId) ||
    /^0+$/u.test(spanId)
  )
    return undefined

  return { traceId, spanId, traceFlags }
}

export function formatTraceparent(context: TraceContext): string {
  if (
    !traceIdPattern.test(context.traceId) ||
    !spanIdPattern.test(context.spanId) ||
    !traceFlagsPattern.test(context.traceFlags) ||
    /^0+$/u.test(context.traceId) ||
    /^0+$/u.test(context.spanId)
  )
    throw new Error('Invalid W3C trace context')

  return `00-${context.traceId}-${context.spanId}-${context.traceFlags}`
}

export function injectTraceContext(
  headers: Headers | Record<string, string>,
  context: TraceContext,
  requestId?: string
): void {
  const traceparent = formatTraceparent(context)

  if (headers instanceof Headers) headers.set(TraceparentHeader, traceparent)
  else headers[TraceparentHeader] = traceparent

  if (requestId !== undefined) {
    const safeRequestId = normalizeRequestId(requestId)

    if (headers instanceof Headers) headers.set(RequestIdHeader, safeRequestId)
    else headers[RequestIdHeader] = safeRequestId
  }
}

export function normalizeRequestId(value: string | undefined | null): string {
  if (RuntimeType.isString(value) && /^[A-Za-z0-9._:-]{1,128}$/u.test(value)) return value
  telemetrySequence += 1

  return `req-${Date.now().toString(36)}-${telemetrySequence.toString(36)}`
}

export function statusClass(status: number): `${1 | 2 | 3 | 4 | 5}xx` | 'unknown' {
  if (!Number.isInteger(status) || status < 100 || status > 599) return 'unknown'

  return (['1xx', '2xx', '3xx', '4xx', '5xx'] as const)[Math.floor(status / 100) - 1] ?? 'unknown'
}

export function templateRoute(pathname: string): string {
  const path = pathname.split('?', 1)[0] ?? '/'
  const segments = path.split('/').filter(Boolean)

  if (segments.length === 0) return '/'

  if (segments.length > MaxTrustedRouteSegments) return '/unknown'

  const prefix = `/${segments.slice(0, 2).join('/')}`

  const trustedPrefix = TrustedRoutePrefixes.find(
    candidate => prefix === candidate || path === candidate || path.startsWith(`${candidate}/`)
  )

  if (trustedPrefix === undefined) return '/unknown'

  const prefixSegments = trustedPrefix.split('/').filter(Boolean)

  if (segments.length < prefixSegments.length || !prefixSegments.every((segment, index) => segments[index] === segment))
    return '/unknown'

  const result = segments.map((segment, index) => (index < prefixSegments.length ? segment : ':id')).join('/')

  return `/${result}`
}

export function safeOperation(value: string, fallback = 'unknown'): string {
  const normalized = value.trim().replace(/[^A-Za-z0-9._:/-]/gu, '_')

  if (!normalized || normalized.length > 120 || sensitiveKeyPattern.test(normalized)) return fallback

  return normalized
}

const knownTelemetryServices = new Set([
  'kitman-api',
  'kitman-compression',
  'kitman-provider',
  'kitman-runner',
  'kitman-sdk',
  'kitman-worker',
  'kitman-workflow',
  'drill',
  'test-service'
])

function safeServiceName(value: string): string {
  const normalized = safeOperation(value, 'unknown')

  return knownTelemetryServices.has(normalized) ? normalized : 'unknown'
}

interface BoundedMetricLabelDomains {
  readonly [label: string]: ReadonlySet<string>
}

const boundedMetricLabelValues: BoundedMetricLabelDomains = {
  transport: new Set(['http', 'provider', 'runner', 'live', 'internal', 'unknown']),
  method: new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD', 'unknown']),
  status_class: new Set(['1xx', '2xx', '3xx', '4xx', '5xx', 'unknown']),
  outcome: new Set([
    'accepted',
    'applied',
    'blocked',
    'completed',
    'conflict',
    'current',
    'deferred',
    'degraded',
    'error',
    'failed',
    'ignored',
    'manual',
    'ok',
    'ready',
    'rejected',
    'recorded',
    'reconciled_absent',
    'reconciled_applied',
    'success',
    'failure',
    'unauthorized',
    'retryable',
    'skipped',
    'not_found',
    'unknown'
  ]),
  kind: new Set(['step_attempt', 'loop_step', 'loop', 'web', 'legacy', 'unknown']),
  channel: new Set(['event', 'presence', 'unknown']),
  provider: new Set(['github', 'gitlab', 'unknown']),
  retry: new Set(['true', 'false', 'unknown']),
  transient: new Set(['true', 'false', 'unknown']),
  scope: new Set(['runner', 'replica', 'unknown']),
  child: new Set(['board', 'workflow', 'loop_change', 'runner', 'unknown']),
  phase: new Set([
    'queue',
    'claim',
    'preparation',
    'sandbox_launch',
    'harness_execution',
    'verification',
    'review',
    'delivery',
    'completion',
    'unknown'
  ]),
  provider_path: new Set(['gitlab', 'github', 'git', 'verification', 'unknown']),
  format: new Set(['zstd', 'gzip', 'unknown']),
  category: new Set([
    'claim',
    'certification',
    'durability',
    'execution',
    'failure',
    'lease',
    'projection',
    'provider',
    'redaction',
    'replay',
    'unknown'
  ]),
  severity: new Set(['page', 'ticket', 'unknown']),
  signal: new Set(['log', 'metric', 'span', 'trace', 'unknown']),
  reason: new Set([
    'attribute_limit',
    'event_limit',
    'fanout_dispatch_dropped',
    'invalid_definition',
    'series_limit',
    'unsafe_attribute_key',
    'unsafe_attribute_value',
    'unsafe_field',
    'unknown'
  ]),
  reason_code: new Set([
    'claim_failed',
    'claim_preparation_failed',
    'certification_invalid',
    'durability_unavailable',
    'heartbeat_failed',
    'lease_heartbeat_failed',
    'live_replay_failed',
    'lost_host',
    'preflight_blocked',
    'provider_effect_unknown',
    'provider_identity_conflict',
    'provider_reconciliation_manual',
    'redaction_finding',
    'stored_event_not_web_compatible',
    'transition_missing_outbox',
    'transition_missing_event',
    'unknown',
    'EXTERNAL_EFFECT_UNKNOWN',
    'GITLAB_PROVIDER_ERROR',
    'IDEMPOTENCY_CONFLICT',
    'MERGE_CONFLICT',
    'PROVIDER_RESPONSE_MISMATCH'
  ]),
  classification: new Set(['unknown', 'secret', 'raw_body', 'unsafe_label', 'scanner_failure']),
  surface: new Set(['trace', 'metric', 'log', 'export', 'unknown']),
  projection: new Set(['live_events', 'live_web_ack', 'unknown']),
  profile: new Set(['default', 'unknown'])
}

const knownMetricOperations = new Set([
  'trigger.ingest',
  'trigger.reconcile',
  'worker.start',
  'runner.pickup',
  'outbox.deliver',
  'provider_request',
  'create_branch',
  'update_branch',
  'create_change_request',
  'create_final_change_request',
  'create_merge_request',
  'merge_intermediate',
  'merge_final',
  'merge_merge_request',
  'record_review',
  'revert',
  'reconcile',
  'team_create',
  'repair',
  'compress',
  'decompress',
  'unknown'
])

const requestTraceContexts = new WeakMap<object, TraceContext>()

/** Attach the span created at an HTTP boundary for downstream application seams. */
export function attachRequestTraceContext<RequestObject extends object>(
  request: RequestObject,
  context: TraceContext
): void {
  requestTraceContexts.set(request, context)
}

export function requestTraceContext<RequestObject extends object>(request: RequestObject): TraceContext | undefined {
  return requestTraceContexts.get(request)
}

interface MutableTelemetryAttributes {
  [key: string]: TelemetryAttributeValue
}

const nanos = (unixMs: number) => BigInt(Math.round(unixMs * 1_000)) * 1_000n

/** An Effect `Tracer` span behind the same attribute, event and redaction bounds as every other signal. */
export class TelemetrySpan {
  readonly context: TraceContext
  private readonly attributes: MutableTelemetryAttributes = {}
  private readonly events: SpanEvent[] = []
  private ended = false
  private status: SpanStatus = 'unset'
  private errorType = 'UnknownError'

  constructor(
    private readonly telemetry: Telemetry,
    readonly name: string,
    readonly span: Tracer.Span,
    readonly parentSpanId: string | undefined,
    traceFlags: string,
    readonly startTimeUnixMs: number,
    private readonly order: number,
    attributes: TelemetryAttributes
  ) {
    this.context = { traceId: span.traceId, spanId: span.spanId, traceFlags }
    this.setAttributes(attributes)
  }

  setAttribute<ValueType>(key: string, value: ValueType): this {
    if (!safeKeyPattern.test(key) || isSensitiveTelemetryKey(key)) {
      this.telemetry.overflow('span', 'unsafe_attribute_key')
      this.telemetry.counter('redaction_findings_total', { classification: 'unknown', surface: 'trace' })

      return this
    }

    if (!(key in this.attributes) && Object.keys(this.attributes).length >= MaxSpanAttributes) {
      this.telemetry.overflow('span', 'attribute_limit')

      return this
    }

    const safe = safeTelemetryValue(value, `span.${key}`, () =>
      this.telemetry.counter('redaction_findings_total', { classification: 'unknown', surface: 'trace' })
    )

    if (safe === undefined) {
      this.telemetry.overflow('span', 'unsafe_attribute_value')

      return this
    }

    this.attributes[key] = safe
    this.span.attribute(key, safe)

    return this
  }

  setAttributes(attributes: TelemetryAttributes): this {
    for (const [key, value] of Object.entries(attributes)) this.setAttribute(key, value)

    return this
  }

  addEvent(name: string, attributes: TelemetryAttributes = {}): this {
    if (this.events.length >= MaxSpanEvents) {
      this.telemetry.overflow('span', 'event_limit')

      return this
    }

    const safeName = safeOperation(name)
    const safeAttributes: MutableTelemetryAttributes = {}

    for (const [key, value] of Object.entries(attributes).slice(0, MaxSpanEventAttributes)) {
      if (!safeKeyPattern.test(key) || isSensitiveTelemetryKey(key)) {
        this.telemetry.counter('redaction_findings_total', { classification: 'unknown', surface: 'trace' })
        continue
      }

      const safe = safeTelemetryValue(value, `span.event.${key}`, () =>
        this.telemetry.counter('redaction_findings_total', { classification: 'unknown', surface: 'trace' })
      )

      if (safe !== undefined) safeAttributes[key] = safe
    }

    const timeUnixMs = this.telemetry.now()
    this.events.push({ name: safeName, timeUnixMs, attributes: safeAttributes })
    this.span.event(safeName, nanos(timeUnixMs), safeAttributes)

    return this
  }

  recordException<ErrorType>(error: ErrorType): this {
    this.errorType = error instanceof Error ? error.name : 'UnknownError'
    this.setAttribute('error.type', this.errorType)

    if (RuntimeType.isObject(error) && error !== null) {
      const code = Object.getOwnPropertyDescriptor(error, 'code')?.value

      if (RuntimeType.isString(code)) this.setAttribute('error.code', code)
    }

    this.status = 'error'
    this.addEvent('exception')

    return this
  }

  end(status: SpanStatus = this.status === 'error' ? 'error' : 'ok'): void {
    if (this.ended) return
    this.ended = true
    this.status = status
    const endTimeUnixMs = Math.max(this.startTimeUnixMs, this.telemetry.now())
    // Only the error's name reaches the exporter; its message may carry provider text.
    this.span.end(nanos(endTimeUnixMs), status === 'error' ? Exit.fail(safeOperation(this.errorType)) : Exit.void)
    this.telemetry.finishSpan(
      {
        traceId: this.context.traceId,
        spanId: this.context.spanId,
        ...(this.parentSpanId === undefined ? undefined : { parentSpanId: this.parentSpanId }),
        name: this.name,
        serviceName: this.telemetry.serviceName,
        startTimeUnixMs: this.startTimeUnixMs,
        endTimeUnixMs,
        status,
        attributes: { ...this.attributes },
        events: this.events.map(event => ({ ...event, attributes: { ...event.attributes } }))
      },
      this.order
    )
  }
}

const effectMetrics = new Map(
  MetricDefinitions.map(definition => {
    const options = { description: definition.help }

    const metric: Metric.Metric<number, unknown> =
      definition.type === 'counter'
        ? Metric.counter(definition.name, options)
        : definition.type === 'gauge'
          ? Metric.gauge(definition.name, options)
          : Metric.histogram(definition.name, { ...options, boundaries: definition.buckets ?? defaultBuckets })

    return [definition.name, metric]
  })
)

function seriesSnapshot(metric: Metric.Metric.Snapshot): MetricSeriesSnapshot | undefined {
  const labels = { ...metric.attributes }

  switch (metric.type) {
    case 'Counter':
      return { name: metric.id, type: 'counter', labels, value: Number(metric.state.count) }
    case 'Gauge':
      return { name: metric.id, type: 'gauge', labels, value: Number(metric.state.value) }
    case 'Histogram':
      return {
        name: metric.id,
        type: 'histogram',
        labels,
        count: metric.state.count,
        sum: metric.state.sum,
        buckets: {
          ...Object.fromEntries(metric.state.buckets.map(([bound, count]) => [String(bound), count])),
          '+Inf': metric.state.count
        }
      }
    default:
      return undefined
  }
}

/** The process's Effect services that receive spans and logs: an OTLP tracer and loggers, or JSON log lines. */
type TelemetryExport = Context.Context<never>

export class Telemetry {
  readonly serviceName: string
  readonly metricRegistry: Metric.MetricRegistry
  private readonly metricServices: Context.Context<never>
  /** The latest finished spans with their start order, written round the ring. */
  private readonly spans: (readonly [number, SpanRecord])[] = []
  private finishedSpans = 0
  private readonly series = new Set<string>()
  private readonly maxSpans: number
  private readonly maxSeries: number
  private readonly reservedSeriesLimit: number
  private reservedSeries = 0
  private readonly clock: () => number
  private exportServices: TelemetryExport | undefined
  private recordSpans = true
  private recordMetrics = true
  private recordLogs = true
  private propagateTrace = true
  private nextSpanOrder = 0
  private recordingOverflow = false

  constructor(input: {
    readonly serviceName: string
    readonly clock?: () => number
    readonly maxSpans?: number
    readonly maxMetricSeries?: number
    readonly metricRegistry?: Metric.MetricRegistry
  }) {
    this.serviceName = safeServiceName(input.serviceName)
    this.clock = input.clock ?? (() => Date.now())
    this.maxSpans = Math.max(1, Math.min(input.maxSpans ?? MaxTelemetrySpans, MaxTelemetrySpans))
    this.maxSeries = Math.max(1, Math.min(input.maxMetricSeries ?? MaxMetricSeries, MaxMetricSeries))
    this.reservedSeriesLimit = Math.min(64, Math.max(1, Math.floor(this.maxSeries / 8)))
    this.metricRegistry = input.metricRegistry ?? new Map()
    this.metricServices = Context.make(Metric.MetricRegistry, this.metricRegistry)
  }

  setExport(services: TelemetryExport | undefined): void {
    this.exportServices = services
  }

  /** Disable span retention/export while keeping trace context propagation and RED metrics available. */
  setSpanRecordingEnabled(enabled: boolean): void {
    this.recordSpans = enabled

    if (!enabled) {
      this.spans.length = 0
      this.finishedSpans = 0
    }
  }

  setMetricsEnabled(enabled: boolean): void {
    this.recordMetrics = enabled
  }

  setLogRecordingEnabled(enabled: boolean): void {
    this.recordLogs = enabled
  }

  setTracePropagationEnabled(enabled: boolean): void {
    this.propagateTrace = enabled
  }

  isTracePropagationEnabled(): boolean {
    return this.propagateTrace
  }

  now(): number {
    return this.clock()
  }

  startSpan(
    name: string,
    options: { readonly parent?: TraceContext | string | null; readonly attributes?: TelemetryAttributes } = {}
  ): TelemetrySpan {
    const parent = RuntimeType.isString(options.parent)
      ? parseTraceparent(options.parent)
      : (options.parent ?? undefined)

    const traceFlags = parent?.traceFlags ?? '01'
    const startTimeUnixMs = this.now()
    const safeName = safeOperation(name)

    const tracer =
      this.recordSpans && this.exportServices !== undefined
        ? Context.get(this.exportServices, Tracer.Tracer)
        : Tracer.nativeTracer

    const span = tracer.span({
      name: safeName,
      parent: Option.map(Option.fromUndefinedOr(parent), context =>
        Tracer.externalSpan({ traceId: context.traceId, spanId: context.spanId, sampled: context.traceFlags === '01' })
      ),
      annotations: Context.empty(),
      links: [],
      startTime: nanos(startTimeUnixMs),
      kind: 'internal',
      root: false,
      sampled: traceFlags === '01'
    })

    return new TelemetrySpan(
      this,
      safeName,
      span,
      parent?.spanId,
      traceFlags,
      startTimeUnixMs,
      this.nextSpanOrder++,
      options.attributes ?? {}
    )
  }

  counter(name: string, labels: TelemetryLabelInput = {}, value = 1): void {
    this.record(name, 'counter', value, labels)
  }

  gauge(name: string, value: number, labels: TelemetryLabelInput = {}): void {
    this.record(name, 'gauge', value, labels)
  }

  histogram(name: string, value: number, labels: TelemetryLabelInput = {}): void {
    this.record(name, 'histogram', value, labels)
  }

  log(event: string, fields: TelemetryAttributes = {}, span?: TelemetrySpan): void {
    if (!this.recordLogs) return
    const safeFields: MutableTelemetryAttributes = {}

    for (const [key, value] of Object.entries(fields).slice(0, MaxSpanAttributes)) {
      if (!safeKeyPattern.test(key) || isSensitiveTelemetryKey(key)) {
        this.overflow('log', 'unsafe_field')
        this.counter('redaction_findings_total', { classification: 'unknown', surface: 'log' })
        continue
      }

      const safe = safeTelemetryValue(value, `log.${key}`, () =>
        this.counter('redaction_findings_total', { classification: 'unknown', surface: 'log' })
      )

      if (safe !== undefined) safeFields[key] = safe
    }

    if (this.exportServices === undefined) return

    const record = Effect.logInfo(safeOperation(event)).pipe(
      Effect.annotateLogs({ ...safeFields, service: this.serviceName })
    )

    Effect.runSyncWith(this.exportServices)(span === undefined ? record : Effect.withParentSpan(record, span.span))
  }

  overflow(signal: string, reason: string): void {
    if (this.recordingOverflow) return
    this.recordingOverflow = true

    try {
      this.record('telemetry_overflow_total', 'counter', 1, {
        signal: safeOperation(signal),
        reason: safeOperation(reason)
      })
    } finally {
      this.recordingOverflow = false
    }
  }

  prometheus(): string {
    if (!this.recordMetrics) return ''

    return prometheusFrom(
      new Map([...this.metricRegistry].filter(([, metric]) => metric.attributes?.service === this.serviceName))
    )
  }

  snapshot(): TelemetrySnapshot {
    const series = Metric.snapshotUnsafe(this.metricServices)
      .filter(metric => metric.attributes?.service === this.serviceName)
      .flatMap(metric => seriesSnapshot(metric) ?? [])

    return {
      serviceName: this.serviceName,
      spans: [...this.spans]
        .sort(([left], [right]) => left - right)
        .map(([, span]) => ({ ...span, attributes: { ...span.attributes }, events: [...span.events] })),
      metrics: { series, seriesCount: series.length }
    }
  }

  finishSpan(span: SpanRecord, order: number): void {
    if (!this.recordSpans) return

    this.spans[this.finishedSpans % this.maxSpans] = [order, span]
    this.finishedSpans += 1
  }

  private record(name: string, type: MetricType, value: number, labels: TelemetryLabelInput): void {
    if (!this.recordMetrics) return
    const definition = metricDefinitions.get(name)
    const metric = effectMetrics.get(name)

    if (definition?.type !== type || metric === undefined) {
      this.overflow('metric', 'invalid_definition')

      return
    }

    const attributes = boundedMetricLabels(definition, { ...labels, service: this.serviceName })

    if (!this.admitSeries(definition, attributes)) return
    Metric.withAttributes(metric, attributes).updateUnsafe(Number.isFinite(value) ? value : 0, this.metricServices)
  }

  /** Admits a new label set while the series bounds hold, keeping room for the non-HTTP metrics. */
  private admitSeries(definition: MetricDefinition, attributes: Readonly<Record<string, string>>): boolean {
    const key = `${definition.name}|${definition.labelNames.map(name => attributes[name]).join('|')}`

    if (this.series.has(key)) return true
    const limit = Math.min(definition.maxSeries ?? this.maxSeries, this.maxSeries)
    const reserved = !['http_requests_total', 'http_request_duration_seconds'].includes(definition.name)
    const regularSeries = this.series.size - this.reservedSeries

    const exhausted = reserved
      ? this.reservedSeries >= this.reservedSeriesLimit
      : regularSeries >= Math.max(1, limit - this.reservedSeriesLimit)

    if (exhausted || this.series.size >= limit) {
      this.overflow('metric', 'series_limit')

      return false
    }

    this.series.add(key)

    if (reserved) this.reservedSeries += 1

    return true
  }
}

function prometheusFrom(registry: Metric.MetricRegistry): string {
  return PrometheusMetrics.formatUnsafe(Context.make(Metric.MetricRegistry, registry))
}

const processTelemetryRegistry = new Map<string, Telemetry>()

/** One Effect metric registry for every process-level service, so a single OTLP exporter or scrape covers them. */
const processMetricRegistry: Metric.MetricRegistry = new Map()

let processTelemetryExport: TelemetryExport | undefined

export function registerProcessTelemetry(telemetry: Telemetry): Telemetry {
  const serviceName = telemetry.serviceName
  processTelemetryRegistry.delete(serviceName)
  processTelemetryRegistry.set(serviceName, telemetry)

  if (processTelemetryRegistry.size > MaxTelemetryServices) {
    const oldest = processTelemetryRegistry.keys().next().value

    if (oldest !== undefined && oldest !== serviceName) processTelemetryRegistry.delete(oldest)
  }

  telemetry.setExport(processTelemetryExport)

  return telemetry
}

/** Returns one bounded recorder per service process for library seams. */
export function getProcessTelemetry(serviceName: string): Telemetry {
  const key = safeServiceName(serviceName)

  return (
    processTelemetryRegistry.get(key) ??
    registerProcessTelemetry(new Telemetry({ serviceName: key, metricRegistry: processMetricRegistry }))
  )
}

function configureProcessTelemetryExport(services: TelemetryExport | undefined): void {
  processTelemetryExport = services

  for (const telemetry of processTelemetryRegistry.values()) telemetry.setExport(services)
}

/** Prometheus exposition of every registered service, each metric family once. */
export function processTelemetryPrometheus(): string {
  const registries = new Set([...processTelemetryRegistry.values()].map(telemetry => telemetry.metricRegistry))

  return prometheusFrom(new Map([...registries].flatMap(registry => [...registry])))
}

/** How long the collector has to answer one export. */
const collectorTimeout = '10 seconds'

/**
 * The collector's HttpClient, failing an export the collector has not answered in time as a dropped connection is.
 * fetch never gives up on a collector that accepts and stays silent, and each export it holds keeps its batch:
 * measured, 20k log lines retained 22 MB with 21 exports hung. A failed export disables the exporter for 60 s.
 */
const collectorHttpClient = Layer.effect(HttpClient.HttpClient)(
  Effect.map(HttpClient.HttpClient, client =>
    HttpClient.transform(client, (response, request) =>
      Effect.timeoutOrElse(response, {
        duration: collectorTimeout,
        orElse: () =>
          Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: `The collector did not answer in ${collectorTimeout}`
              })
            })
          )
      })
    )
  )
).pipe(Layer.provide(FetchHttpClient.layer))

/**
 * Exports the process's telemetry while the layer is alive, and provides the same tracer and loggers to the effects
 * it is provided to. With `OTEL_EXPORTER_OTLP_ENDPOINT` set, spans, logs and the process metric registry go to that
 * OTLP/HTTP collector; otherwise logs are written to stdout as JSON lines and spans stay in process.
 */
export const layerProcessTelemetryExport = (serviceName: string): Layer.Layer<never, Config.ConfigError> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const endpoint = yield* Config.NonEmptyString('OTEL_EXPORTER_OTLP_ENDPOINT').pipe(Config.option)

      const services = Option.isNone(endpoint)
        ? Context.make(Logger.CurrentLoggers, new Set([Logger.consoleJson]))
        : yield* Layer.build(
            Otlp.layerJson({
              baseUrl: endpoint.value,
              resource: { serviceName: safeServiceName(serviceName) },
              loggerMergeWithExisting: false
            }).pipe(
              Layer.provide(collectorHttpClient),
              Layer.provide(Layer.succeed(Metric.MetricRegistry, processMetricRegistry))
            )
          )

      yield* Effect.acquireRelease(
        Effect.sync(() => configureProcessTelemetryExport(services)),
        () => Effect.sync(() => configureProcessTelemetryExport(undefined))
      )

      return services
    })
  )

function boundedMetricLabels(definition: MetricDefinition, labels: TelemetryLabelInput) {
  const bounded: { [key: string]: string } = {}

  for (const key of definition.labelNames) bounded[key] = safeMetricLabel(labels[key], key) ?? 'unknown'

  return bounded
}

/** Label verdicts by key and value. `metricLabel` is pure and label inputs repeat on every request. */
const metricLabels = new Map<string, string>()

// ponytail: cleared when full; an LRU if label churn ever evicts the hot entries.
const MaxRememberedMetricLabels = 4_096

function safeMetricLabel<ValueType>(value: ValueType, key: string): string | undefined {
  if (!RuntimeType.isString(value)) return undefined

  if (value.length > 120) return 'unknown'
  const rememberKey = `${key}\u0000${value}`
  const remembered = metricLabels.get(rememberKey)

  if (remembered !== undefined) return remembered
  const label = metricLabel(value, key)

  if (metricLabels.size >= MaxRememberedMetricLabels) metricLabels.clear()
  metricLabels.set(rememberKey, label)

  return label
}

function metricLabel(value: string, key: string): string {
  const redacted = redactDurableSurface(value, `metric.${key}`, { leavesKitman: true })

  if (redacted.findings.length > 0) return 'unknown'

  if (value.length === 0 || value.length > 120 || /[\r\n]/u.test(value)) return 'unknown'

  if (identifierValuePattern.test(key) || isSensitiveTelemetryKey(key)) return 'unknown'

  const normalized = value.replace(/[^A-Za-z0-9._:/+-]/gu, '_')

  if (key === 'operation') {
    if (normalized.startsWith('/')) return templateRoute(normalized)

    return knownMetricOperations.has(normalized) ? normalized : 'unknown'
  }

  if (key === 'service') return safeServiceName(normalized)
  const domain = boundedMetricLabelValues[key]

  if (domain === undefined || !domain.has(normalized)) return 'unknown'

  return normalized
}

function safeTelemetryValue<ValueType>(
  value: ValueType,
  path: string,
  onRedactionFinding?: () => void
): TelemetryAttributeValue | undefined {
  const redacted = redactDurableSurface(value, path, { leavesKitman: true })

  if (redacted.findings.length > 0) {
    onRedactionFinding?.()

    return RuntimeType.isString(value) ? '[REDACTED]' : undefined
  }

  if (RuntimeType.isString(value)) return value.slice(0, MaxTelemetryTextLength)

  if (RuntimeType.isNumber(value) && Number.isFinite(value)) return value

  if (RuntimeType.isBoolean(value)) return value

  return undefined
}
