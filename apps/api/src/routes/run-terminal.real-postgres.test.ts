import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, TranscriptStore } from '@kitman/application'
import { createId } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  members,
  organizations,
  runners,
  runs,
  stepAttempts,
  teams,
  transcriptEntries,
  users
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import type { ActorContext } from '../auth/actor-context'
import { AppConfigLive } from '../infra/config'
import { ForbiddenError } from '../http-error'
import { AppLayer } from '../layer'
import { AuditService } from '../services/audit.service'
import { RunnerService } from '../services/runner.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `run-terminal-${createId()}`

const apiUrl = 'http://localhost:3000'

const runtime = ManagedRuntime.make(
  Layer.mergeAll(AppLayer, AppConfigLive, BunServices.layer).pipe(
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          POSTGRES_URL: testPostgresUrl ?? 'postgres://unused',
          BETTER_AUTH_SECRET: testBetterAuthSecret,
          BETTER_AUTH_URL: apiUrl,
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
          KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
        })
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const humanActor = (userId: string, workspaceId: string): ActorContext => ({
  actorType: 'human',
  actorId: userId,
  userId,
  workspaceId
})

const seed = Effect.gen(function* () {
  const workspaceId = `${id}-workspace`
  const teamId = `${workspaceId}-team`
  const ownerId = `${workspaceId}-owner`
  const adminId = `${workspaceId}-admin`
  const memberId = `${workspaceId}-member`
  const personalRunnerId = `${workspaceId}-personal`
  const sharedRunnerId = `${workspaceId}-shared`
  const runId = `${workspaceId}-run`
  const stepAttemptId = `${workspaceId}-attempt`
  const now = toDate(wallClockMillis())

  // SAFETY: Ed25519 generateKey always returns a key pair.
  const pair = (yield* Effect.promise(() =>
    crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
  )) as CryptoKeyPair

  const publicKey = encodeUnknownJsonStringSync(
    yield* Effect.promise(() => crypto.subtle.exportKey('jwk', pair.publicKey))
  )

  yield* inApp(
    Effect.gen(function* () {
      const db = yield* KitmanDb

      yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
      yield* db.insert(users).values([
        { id: ownerId, name: 'Owner', email: `${ownerId}@example.test` },
        { id: adminId, name: 'Admin', email: `${adminId}@example.test` },
        { id: memberId, name: 'Member', email: `${memberId}@example.test` }
      ])
      yield* db.insert(members).values([
        { id: createId(), organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now },
        { id: createId(), organizationId: workspaceId, userId: adminId, role: 'admin', createdAt: now },
        { id: createId(), organizationId: workspaceId, userId: memberId, role: 'member', createdAt: now }
      ])
      yield* db
        .insert(teams)
        .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })

      const personalHostId = createId()
      const sharedHostId = createId()
      const personalAgentId = createId()
      const sharedAgentId = createId()

      yield* db.insert(agentHosts).values([
        {
          id: personalHostId,
          name: 'personal-host',
          userId: memberId,
          publicKey,
          status: 'active',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        },
        {
          id: sharedHostId,
          name: 'shared-host',
          userId: ownerId,
          publicKey,
          status: 'active',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        }
      ])

      yield* db.insert(agents).values([
        {
          id: personalAgentId,
          name: 'personal-runner',
          userId: memberId,
          hostId: personalHostId,
          status: 'active',
          mode: 'autonomous',
          publicKey,
          metadata: '{}',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        },
        {
          id: sharedAgentId,
          name: 'shared-runner',
          userId: ownerId,
          hostId: sharedHostId,
          status: 'active',
          mode: 'autonomous',
          publicKey,
          metadata: '{}',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        }
      ])

      const capabilities = {
        harnesses: [],
        configWriters: [],
        sandboxBackends: ['host' as const],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: [],
        resourceLimits: { ioConcurrency: 1, computeConcurrency: 1, maxRunSeconds: 3_600 }
      }

      yield* db.insert(runners).values([
        {
          id: personalRunnerId,
          workspaceId,
          agentIdentityId: personalAgentId,
          scopeKind: 'personal',
          ownerUserId: memberId,
          teamAccessMode: 'all',
          name: 'Personal runner',
          status: 'active',
          capabilitiesJson: capabilities,
          lastHeartbeatAt: now,
          credentialProvisionedAt: now,
          createdAt: now,
          updatedAt: now
        },
        {
          id: sharedRunnerId,
          workspaceId,
          agentIdentityId: sharedAgentId,
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          name: 'Shared runner',
          status: 'active',
          capabilitiesJson: capabilities,
          lastHeartbeatAt: now,
          credentialProvisionedAt: now,
          createdAt: now,
          updatedAt: now
        }
      ])

      yield* db.insert(runs).values({
        id: runId,
        workspaceId,
        teamId,
        loopId: 'run-terminal',
        triggerJson: {
          event: 'schedule.fired',
          eventId: createId(),
          occurredAt: toIso(wallClockMillis()),
          metadata: {}
        },
        // SAFETY: nothing here reads the Run's state.
        stateJson: { stepStates: [], resultMetadata: {} } as never,
        resourceVersion: 1,
        claimable: false
      })

      yield* db.insert(stepAttempts).values({
        id: stepAttemptId,
        workspaceId,
        teamId,
        runId,
        stepKey: 'build',
        sequence: 1,
        required: true,
        attempt: 1,
        status: 'running',
        inputManifestJson: { manifestVersion: 1, assembledAt: toIso(wallClockMillis()), entries: [] },
        executionJson: { runner: { id: personalRunnerId }, metadata: {} },
        createdAt: now,
        updatedAt: now
      })
    })
  )

  return { workspaceId, ownerId, adminId, memberId, personalRunnerId, sharedRunnerId, runId, stepAttemptId }
})

const seeded = Effect.runSync(Effect.cached(seed))

contract('run terminal authorization, audit, and transcript (real Postgres)', () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(seeded)))

  it.effect('allows a personal Runner owner and refuses even a Workspace owner who does not own it', () =>
    Effect.gen(function* () {
      const { workspaceId, ownerId, memberId, personalRunnerId } = yield* seeded

      const authorized = yield* inApp(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.authorizeTerminal === undefined) return yield* Effect.die('authorizeTerminal missing')

          return yield* service.authorizeTerminal(humanActor(memberId, workspaceId), personalRunnerId)
        })
      )

      expect(authorized).toEqual({ runnerId: personalRunnerId, userId: memberId })

      const refused = yield* inApp(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.authorizeTerminal === undefined) return yield* Effect.die('authorizeTerminal missing')

          return yield* service.authorizeTerminal(humanActor(ownerId, workspaceId), personalRunnerId).pipe(Effect.flip)
        })
      )

      expect(refused).toBeInstanceOf(ForbiddenError)
    })
  )

  it.effect('allows Workspace owner and admin on a shared Runner and refuses a regular member', () =>
    Effect.gen(function* () {
      const { workspaceId, ownerId, adminId, memberId, sharedRunnerId } = yield* seeded

      for (const allowedUser of [ownerId, adminId]) {
        const result = yield* inApp(
          Effect.gen(function* () {
            const service = yield* RunnerService

            if (service.authorizeTerminal === undefined) return yield* Effect.die('authorizeTerminal missing')

            return yield* service.authorizeTerminal(humanActor(allowedUser, workspaceId), sharedRunnerId)
          })
        )

        expect(result).toEqual({ runnerId: sharedRunnerId, userId: allowedUser })
      }

      const refused = yield* inApp(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.authorizeTerminal === undefined) return yield* Effect.die('authorizeTerminal missing')

          return yield* service.authorizeTerminal(humanActor(memberId, workspaceId), sharedRunnerId).pipe(Effect.flip)
        })
      )

      expect(refused).toBeInstanceOf(ForbiddenError)
    })
  )

  it.effect('persists run_terminal_opened in audit_events and terminal_opened in transcript_entries', () =>
    Effect.gen(function* () {
      const { workspaceId, memberId, personalRunnerId, runId, stepAttemptId } = yield* seeded

      yield* inApp(
        Effect.gen(function* () {
          const audit = yield* AuditService
          const transcripts = yield* TranscriptStore

          yield* audit.record({
            actor: { actorType: 'human', actorId: memberId },
            workspaceId,
            action: 'run_terminal_opened',
            entityType: 'run',
            entityId: runId,
            metadata: { mode: 'shell', runnerId: personalRunnerId, stepAttemptId }
          })

          const seq1 = yield* transcripts.appendNext({
            stepAttemptId,
            event: { kind: 'terminal_opened', mode: 'shell', runnerId: personalRunnerId },
            authorUserId: memberId
          })

          const seq2 = yield* transcripts.appendNext({
            stepAttemptId,
            event: { kind: 'terminal_opened', mode: 'attach', runnerId: personalRunnerId },
            authorUserId: memberId
          })

          expect(seq1).toBe(1)
          expect(seq2).toBe(2)

          const db = yield* KitmanDb

          const auditRows = yield* db
            .select()
            .from(auditEvents)
            .where(and(eq(auditEvents.workspaceId, workspaceId), eq(auditEvents.action, 'run_terminal_opened')))

          expect(auditRows).toHaveLength(1)
          expect(auditRows[0]?.entityType).toBe('run')
          expect(auditRows[0]?.entityId).toBe(runId)
          expect(auditRows[0]?.metadataJson).toEqual({
            mode: 'shell',
            runnerId: personalRunnerId,
            stepAttemptId
          })

          const transcriptRows = yield* db
            .select()
            .from(transcriptEntries)
            .where(eq(transcriptEntries.stepAttemptId, stepAttemptId))

          expect(transcriptRows).toHaveLength(2)
          expect(transcriptRows.map(row => row.eventJson)).toEqual([
            { kind: 'terminal_opened', mode: 'shell', runnerId: personalRunnerId },
            { kind: 'terminal_opened', mode: 'attach', runnerId: personalRunnerId }
          ])
        })
      )
    })
  )
})
