import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { decodeJsonString } from '@kitman/core/json'
import type { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { CliError } from './errors'

/** The connected Kitman API does not support a CLI capability; `code` and `retryable` reach the JSON error output. */
export class CapabilityUnsupported extends Data.TaggedError('CapabilityUnsupported')<{ readonly capability: string }> {
  readonly code = 'CAPABILITY_UNSUPPORTED'
  readonly retryable = false

  override get message() {
    return `${this.capability} is not supported by the connected Kitman API.`
  }
}

type JsonRequestInput = {
  readonly method?: string
  readonly headers?: HeadersInit
  readonly body?: JsonValue
}

type JsonInputObject = {
  readonly [field: string]: JsonValue
}

type OperationalCliClient = {
  readonly trigger: (input: JsonInputObject, idempotencyKey: string) => Effect.Effect<unknown, Error>
  readonly publishSchedule: (
    scheduleId: string,
    input: JsonInputObject,
    idempotencyKey: string
  ) => Effect.Effect<unknown, Error>
  readonly reconcileDelivery: (input: JsonInputObject, idempotencyKey: string) => Effect.Effect<unknown, Error>
  readonly deliver: (input: JsonInputObject, idempotencyKey: string) => Effect.Effect<unknown, Error>
  readonly listWorkUnits: (input: ListWorkUnitsInput) => Effect.Effect<unknown, Error>
  readonly getWorkUnit: (workUnitId: string) => Effect.Effect<unknown, Error>
  readonly mutateWorkUnit: (
    workUnitId: string,
    action: 'claim' | 'start' | 'heartbeat' | 'complete' | 'fail' | 'cancel',
    input: JsonInputObject,
    idempotencyKey: string
  ) => Effect.Effect<unknown, Error>
}

type ListWorkUnitsInput = {
  readonly kind?: string
  readonly status?: string
  readonly runnerId?: string
  readonly replicaId?: string
  readonly runId?: string
  readonly limit?: number
}

export function createOperationalCliClient(client: KitmanEffectClient): OperationalCliClient {
  const request = <T>(operation: string, path: string, input: JsonRequestInput = {}) =>
    client.requestJson<T>(operation, path, {
      ...input,
      headers: mutationHeaders(input.headers, input.body !== undefined)
    })

  return {
    trigger: (input, idempotencyKey) =>
      request('ingestEvent', '/events', {
        method: 'POST',
        headers: idempotencyHeaders(idempotencyKey),
        body: input
      }),
    publishSchedule: (scheduleId, input, idempotencyKey) =>
      request('publishScheduleVersion', `/schedules/${segment(scheduleId)}/versions`, {
        method: 'POST',
        headers: idempotencyHeaders(idempotencyKey),
        body: input
      }),
    reconcileDelivery: (input, idempotencyKey) =>
      request('reconcileDelivery', '/deliveries', {
        method: 'POST',
        headers: idempotencyHeaders(idempotencyKey),
        body: input
      }),
    deliver: (input, idempotencyKey) =>
      request('deliver', '/deliveries', {
        method: 'POST',
        headers: idempotencyHeaders(idempotencyKey),
        body: input
      }),
    listWorkUnits: input => request('listOperationalWorkUnits', `/work-units${workUnitQuery(input)}`),
    getWorkUnit: workUnitId => request('getOperationalWorkUnit', `/work-units/${segment(workUnitId)}`),
    mutateWorkUnit: (workUnitId, action, input, idempotencyKey) =>
      request(`mutateOperationalWorkUnit:${action}`, `/work-units/${segment(workUnitId)}/${action}`, {
        method: 'POST',
        headers: idempotencyHeaders(idempotencyKey),
        body: input
      })
  }
}

/** The JSON object in a command's `--input`. */
export function parseJsonInput(value: string, label: string) {
  return decodeJsonString(value).pipe(
    Effect.mapError(() => new CliError({ message: `${label} requires valid JSON` })),
    Effect.flatMap(json =>
      RuntimeType.isJsonObject(json)
        ? Effect.succeed<JsonInputObject>(json)
        : Effect.fail(new CliError({ message: `${label} requires a JSON object` }))
    )
  )
}

/** The given idempotency key, or a fresh one for this operation. */
export function idempotencyKey(value: string | undefined, operation: string) {
  const explicit = value?.trim()

  if (explicit) return Effect.succeed(explicit)

  return SecureRandom.SecureRandom.pipe(
    Effect.flatMap(random => random.uuidV4()),
    Effect.map(id => `kitman-cli:${operation}:${id}`),
    Effect.provide(SecureRandom.layerWebCrypto)
  )
}

function segment(value: string) {
  return encodeURIComponent(value)
}

function idempotencyHeaders(key: string) {
  return { 'idempotency-key': key }
}

function mutationHeaders(headers: HeadersInit | undefined, hasBody: boolean) {
  const merged = new Headers(headers)

  if (hasBody && !merged.has('content-type')) merged.set('content-type', 'application/json')

  return merged
}

function workUnitQuery(input: ListWorkUnitsInput) {
  const query = new URLSearchParams()

  if (input.kind !== undefined) query.set('kind', input.kind)

  if (input.status !== undefined) query.set('status', input.status)

  if (input.runnerId !== undefined) query.set('runnerId', input.runnerId)

  if (input.replicaId !== undefined) query.set('replicaId', input.replicaId)

  if (input.runId !== undefined) query.set('runId', input.runId)

  if (input.limit !== undefined) query.set('limit', String(input.limit))

  return queryString(query)
}

function queryString(query: URLSearchParams) {
  return query.size === 0 ? '' : `?${query.toString()}`
}
