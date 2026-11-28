import { guard } from '@kitman/core/schema'
import { canonicalSha256, createId, SafeJson, type Event } from '@kitman/core'
import { digestSha256, hmacSha256, randomBase64Url, timingSafeEqualText } from '@kitman/core/crypto'
import { decodeJsonStringOption } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { integrations, teams } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { CredentialEncryptionService } from './credential-encryption.service'
import { KitmanDb } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { EventService, type EventAdmission } from './event.service'

export const monitoringAlertEvent = 'monitoring.alert'

const provider = 'monitoring'

const replayWindowSeconds = 300

const eventDataSchema = guard(SafeJson)

const asEventData = (value: JsonValue): SafeJson =>
  value === null || RuntimeType.isString(value) || RuntimeType.isNumber(value) || RuntimeType.isBoolean(value)
    ? value
    : RuntimeType.isJsonObject(value)
      ? asEventObject(value)
      : value.map(asEventData)

const asEventObject = (value: JsonObject) =>
  Object.fromEntries(Object.entries(value).map(([key, item]) => [key, asEventData(item)]))

/** The alert as Event data: an object of non-empty strings, numbers, booleans, lists and objects keyed by names. */
const eventData = (value: JsonValue | undefined) =>
  RuntimeType.isJsonObject(value) && eventDataSchema(value) ? asEventObject(value) : undefined

/**
 * A monitoring tool signs each alert with HMAC-SHA256 of `<timestamp>.<body>` under the Connection's secret and sends
 * the hex digest as `X-Kitman-Signature: sha256=<digest>` beside `X-Kitman-Timestamp: <unix seconds>`.
 */
export type SignedAlert = {
  readonly workspaceId: string
  readonly key: string
  readonly signature: string | undefined
  readonly timestamp: string | undefined
  readonly body: Uint8Array
}

export class MonitoringConnections extends Context.Service<
  MonitoringConnections,
  {
    /** Connects a monitoring tool to a Team under `key`, replacing its secret; the secret is returned only here. */
    readonly connect: (input: {
      readonly workspaceId: string
      readonly teamId: string
      readonly key: string
    }) => Effect.Effect<{ readonly connectionId: string; readonly key: string; readonly secret: string }, Error>
    /**
     * Verifies the alert's signature and records it as a `monitoring.alert` Event with the alert as `alert`, once per
     * body, which starts the Loops whose When Clauses match it.
     */
    readonly receive: (alert: SignedAlert) => Effect.Effect<EventAdmission, Error>
  }
>()('MonitoringConnections') {}

const refused = (message: string) => new ApplicationError('forbidden', message)

const verify = (secret: string, alert: SignedAlert, now: Date) =>
  Effect.gen(function* () {
    if (alert.signature === undefined || alert.timestamp === undefined) return yield* refused('The alert is not signed')

    const sentAt = Number(alert.timestamp)

    if (!Number.isInteger(sentAt) || Math.abs(now.getTime() / 1000 - sentAt) > replayWindowSeconds)
      return yield* refused('The alert timestamp is outside the replay window')

    const expected = `sha256=${hmacSha256(secret, [`${alert.timestamp}.`, alert.body], 'hex')}`

    if (!timingSafeEqualText(expected, alert.signature)) return yield* refused('The alert signature is invalid')
  })

export const MonitoringConnectionsLive = Layer.effect(
  MonitoringConnections,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const encryption = yield* CredentialEncryptionService
    const events = yield* EventService

    const connectionOf = (workspaceId: string, key: string) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select()
          .from(integrations)
          .where(
            and(
              eq(integrations.workspaceId, workspaceId),
              eq(integrations.provider, provider),
              eq(integrations.connectionKey, key),
              eq(integrations.status, 'connected')
            )
          )
          .limit(1)

        const teamId = row === undefined ? undefined : row.settingsJson.teamId

        const encrypted = row?.encryptedCredentialsJson

        if (
          row === undefined ||
          encrypted === null ||
          encrypted === undefined ||
          encrypted.version !== 1 ||
          encrypted.algorithm !== 'AES-256-GCM' ||
          !RuntimeType.isString(teamId)
        )
          return yield* new ApplicationNotFoundError('Monitoring Connection not found')

        const credentials = yield* encryption.decryptJson({
          version: 1,
          algorithm: 'AES-256-GCM',
          iv: encrypted.iv,
          ciphertext: encrypted.ciphertext
        })

        const secret = RuntimeType.isJsonObject(credentials) ? credentials.webhookSecret : undefined

        if (!RuntimeType.isString(secret)) return yield* new ApplicationNotFoundError('Monitoring Connection not found')

        return { id: row.id, teamId, secret }
      })

    return MonitoringConnections.of({
      connect: input =>
        Effect.gen(function* () {
          const [team] = yield* db
            .select({ id: teams.id })
            .from(teams)
            .where(and(eq(teams.id, input.teamId), eq(teams.organizationId, input.workspaceId)))
            .limit(1)

          if (team === undefined) return yield* new ApplicationNotFoundError('Team not found')

          const secret = randomBase64Url(32)
          const encryptedCredentialsJson = yield* encryption.encryptJson({ webhookSecret: secret })
          const now = yield* currentDate

          const connected = {
            status: 'connected',
            encryptedCredentialsJson,
            settingsJson: { teamId: input.teamId }
          }

          const [row] = yield* db
            .insert(integrations)
            .values({
              id: createId(),
              workspaceId: input.workspaceId,
              provider,
              connectionKey: input.key,
              ...connected,
              connectedAt: now,
              createdAt: now,
              updatedAt: now
            })
            .onConflictDoUpdate({
              target: [integrations.workspaceId, integrations.provider, integrations.connectionKey],
              set: { ...connected, connectedAt: now, disconnectedAt: null, updatedAt: now }
            })
            .returning({ id: integrations.id })

          if (row === undefined) return yield* new ApplicationError('connection_failed', 'Connection was not stored')

          return { connectionId: row.id, key: input.key, secret }
        }),
      receive: alert =>
        Effect.gen(function* () {
          const connection = yield* connectionOf(alert.workspaceId, alert.key)
          const now = yield* currentDate

          yield* verify(connection.secret, alert, now)

          const parsed = Option.getOrUndefined(decodeJsonStringOption(new TextDecoder().decode(alert.body)))

          const alertData = eventData(parsed)

          if (alertData === undefined)
            return yield* new ApplicationError(
              'alert_invalid',
              'The alert must be a JSON object of non-empty strings, numbers, booleans, lists and objects with keys that start with a letter'
            )

          const bodyDigest = digestSha256(alert.body, 'hex')
          const data = { connection: alert.key, alert: alertData }

          const signature = {
            scheme: 'hmac' as const,
            keyRef: `integration:${connection.id}:webhook`,
            verified: true as const,
            verifiedAt: now.toISOString(),
            bodyDigest,
            replayWindowSeconds
          }

          const event: Event = {
            contractVersion: 'run.v1',
            id: createId(),
            workspaceId: alert.workspaceId,
            teamId: connection.teamId,
            sourceKind: 'webhook',
            eventType: monitoringAlertEvent,
            source: {
              kind: 'webhook',
              integrationId: connection.id,
              provider,
              normalizedEventName: monitoringAlertEvent,
              bodyDigest,
              signature
            },
            auth: { mode: 'verified_signature', signature },
            correlation: { connection: alert.key },
            occurredAt: now.toISOString(),
            receivedAt: now.toISOString(),
            ordering: { key: `integration:${connection.id}`, guarantee: 'arrival', gapPolicy: 'process_arrival' },
            payload: {
              schema: {
                kind: 'typebox_ref',
                name: 'MonitoringAlert',
                version: 'v1',
                sha256: canonicalSha256('MonitoringAlert.v1')
              },
              data,
              digest: canonicalSha256(data)
            },
            deduplication: {
              scope: `integration:${connection.id}:alert`,
              keyDigest: bodyDigest,
              basis: 'provider_body_digest'
            },
            createdAt: now.toISOString()
          }

          return yield* events.ingest({
            ingress: { event },
            authorization: {
              workspaceId: alert.workspaceId,
              teamId: connection.teamId,
              trustedSource: true,
              canWrite: true
            }
          })
        })
    })
  })
)
