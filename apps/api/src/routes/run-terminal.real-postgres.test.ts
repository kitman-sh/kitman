import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, ProgramRunStore, TranscriptStore } from '@kitman/application'
import { createId } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { toDate, toIso, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  auditEvents,
  kitBundles,
  kitVersions,
  members,
  organizations,
  runnerReplicas,
  runners,
  runs,
  stepAttempts,
  teams,
  transcriptEntries,
  users,
  workUnits
} from '@kitman/db'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { and, asc, desc, eq, isNotNull } from 'drizzle-orm'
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
  const otherWorkspaceId = `${id}-workspace-b`
  const teamId = `${workspaceId}-team`
  const ownerId = `${workspaceId}-owner`
  const adminId = `${workspaceId}-admin`
  const memberId = `${workspaceId}-member`
  const personalRunnerId = `${workspaceId}-personal`
  const sharedRunnerId = `${workspaceId}-shared`
  const otherPersonalRunnerId = `${otherWorkspaceId}-personal`
  const otherSharedRunnerId = `${otherWorkspaceId}-shared`
  const runId = `${workspaceId}-run`
  const stepAttemptId = `${workspaceId}-attempt`
  const interleavedAttemptId = `${workspaceId}-attempt-interleaved`
  const concurrentAttemptId = `${workspaceId}-attempt-concurrent`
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

      yield* db.insert(organizations).values([
        { id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now },
        { id: otherWorkspaceId, name: otherWorkspaceId, slug: otherWorkspaceId, createdAt: now }
      ])
      yield* db.insert(users).values([
        { id: ownerId, name: 'Owner', email: `${ownerId}@example.test` },
        { id: adminId, name: 'Admin', email: `${adminId}@example.test` },
        { id: memberId, name: 'Member', email: `${memberId}@example.test` }
      ])
      yield* db.insert(members).values([
        { id: createId(), organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now },
        { id: createId(), organizationId: workspaceId, userId: adminId, role: 'admin', createdAt: now },
        { id: createId(), organizationId: workspaceId, userId: memberId, role: 'member', createdAt: now },
        { id: createId(), organizationId: otherWorkspaceId, userId: memberId, role: 'owner', createdAt: now }
      ])
      yield* db
        .insert(teams)
        .values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now, updatedAt: now })

      const personalHostId = createId()
      const sharedHostId = createId()
      const otherPersonalHostId = createId()
      const otherSharedHostId = createId()
      const personalAgentId = createId()
      const sharedAgentId = createId()
      const otherPersonalAgentId = createId()
      const otherSharedAgentId = createId()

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
        },
        {
          id: otherPersonalHostId,
          name: 'other-personal-host',
          userId: memberId,
          publicKey,
          status: 'active',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        },
        {
          id: otherSharedHostId,
          name: 'other-shared-host',
          userId: memberId,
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
        },
        {
          id: otherPersonalAgentId,
          name: 'other-personal-runner',
          userId: memberId,
          hostId: otherPersonalHostId,
          status: 'active',
          mode: 'autonomous',
          publicKey,
          metadata: '{}',
          activatedAt: now,
          createdAt: now,
          updatedAt: now
        },
        {
          id: otherSharedAgentId,
          name: 'other-shared-runner',
          userId: memberId,
          hostId: otherSharedHostId,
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
        },
        {
          id: otherPersonalRunnerId,
          workspaceId: otherWorkspaceId,
          agentIdentityId: otherPersonalAgentId,
          scopeKind: 'personal',
          ownerUserId: memberId,
          teamAccessMode: 'all',
          name: 'Other workspace personal runner',
          status: 'active',
          capabilitiesJson: capabilities,
          lastHeartbeatAt: now,
          credentialProvisionedAt: now,
          createdAt: now,
          updatedAt: now
        },
        {
          id: otherSharedRunnerId,
          workspaceId: otherWorkspaceId,
          agentIdentityId: otherSharedAgentId,
          scopeKind: 'workspace',
          teamAccessMode: 'all',
          name: 'Other workspace shared runner',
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

      yield* db.insert(stepAttempts).values([
        {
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
        },
        {
          id: interleavedAttemptId,
          workspaceId,
          teamId,
          runId,
          stepKey: 'build',
          sequence: 2,
          required: true,
          attempt: 2,
          status: 'running',
          inputManifestJson: { manifestVersion: 1, assembledAt: toIso(wallClockMillis()), entries: [] },
          executionJson: { runner: { id: personalRunnerId }, metadata: {} },
          createdAt: now,
          updatedAt: now
        },
        {
          id: concurrentAttemptId,
          workspaceId,
          teamId,
          runId,
          stepKey: 'build',
          sequence: 3,
          required: true,
          attempt: 3,
          status: 'running',
          inputManifestJson: { manifestVersion: 1, assembledAt: toIso(wallClockMillis()), entries: [] },
          executionJson: { runner: { id: personalRunnerId }, metadata: {} },
          createdAt: now,
          updatedAt: now
        }
      ])
    })
  )

  return {
    workspaceId,
    otherWorkspaceId,
    ownerId,
    adminId,
    memberId,
    personalRunnerId,
    sharedRunnerId,
    otherPersonalRunnerId,
    otherSharedRunnerId,
    runId,
    stepAttemptId,
    interleavedAttemptId,
    concurrentAttemptId
  }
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

          return yield* service.authorizeTerminal(humanActor(memberId, workspaceId), personalRunnerId, workspaceId)
        })
      )

      expect(authorized).toEqual({ runnerId: personalRunnerId, userId: memberId })

      const refused = yield* inApp(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.authorizeTerminal === undefined) return yield* Effect.die('authorizeTerminal missing')

          return yield* service
            .authorizeTerminal(humanActor(ownerId, workspaceId), personalRunnerId, workspaceId)
            .pipe(Effect.flip)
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

            return yield* service.authorizeTerminal(humanActor(allowedUser, workspaceId), sharedRunnerId, workspaceId)
          })
        )

        expect(result).toEqual({ runnerId: sharedRunnerId, userId: allowedUser })
      }

      const refused = yield* inApp(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.authorizeTerminal === undefined) return yield* Effect.die('authorizeTerminal missing')

          return yield* service
            .authorizeTerminal(humanActor(memberId, workspaceId), sharedRunnerId, workspaceId)
            .pipe(Effect.flip)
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

  it.effect('refuses a Runner from another Workspace even when the caller owns it there', () =>
    Effect.gen(function* () {
      const { workspaceId, memberId, otherPersonalRunnerId, otherSharedRunnerId } = yield* seeded

      for (const crossWorkspaceRunnerId of [otherPersonalRunnerId, otherSharedRunnerId]) {
        const refused = yield* inApp(
          Effect.gen(function* () {
            const service = yield* RunnerService

            if (service.authorizeTerminal === undefined) return yield* Effect.die('authorizeTerminal missing')

            return yield* service
              .authorizeTerminal(humanActor(memberId, workspaceId), crossWorkspaceRunnerId, workspaceId)
              .pipe(Effect.flip)
          })
        )

        expect(refused).toBeInstanceOf(ForbiddenError)
      }
    })
  )

  it.effect('refuses a converse session actor even though actorType is human', () =>
    Effect.gen(function* () {
      const { workspaceId, memberId, personalRunnerId, runId } = yield* seeded

      const refused = yield* inApp(
        Effect.gen(function* () {
          const service = yield* RunnerService

          if (service.authorizeTerminal === undefined) return yield* Effect.die('authorizeTerminal missing')

          return yield* service
            .authorizeTerminal(
              {
                actorType: 'human',
                actorId: memberId,
                userId: memberId,
                workspaceId,
                converse: { runId, step: 'build', lease: 'lease-1', grants: [] }
              },
              personalRunnerId,
              workspaceId
            )
            .pipe(Effect.flip)
        })
      )

      expect(refused).toBeInstanceOf(ForbiddenError)
    })
  )

  it.effect('preserves all events and Runner retry idempotency when appendNext and append interleave', () =>
    Effect.gen(function* () {
      const { memberId, personalRunnerId, interleavedAttemptId } = yield* seeded

      yield* inApp(
        Effect.gen(function* () {
          const transcripts = yield* TranscriptStore
          const db = yield* KitmanDb

          const t1 = yield* transcripts.appendNext({
            stepAttemptId: interleavedAttemptId,
            event: { kind: 'terminal_opened', mode: 'shell', runnerId: personalRunnerId },
            authorUserId: memberId
          })

          expect(t1).toBe(1)

          // Runner's own counter still starts at 1 and collides with terminal_opened at sequence 1.
          yield* transcripts.append({
            stepAttemptId: interleavedAttemptId,
            entries: [
              { sequence: 2, event: { kind: 'message', role: 'assistant', text: 'second' } },
              { sequence: 1, event: { kind: 'message', role: 'assistant', text: 'first' } }
            ]
          })

          // Idempotent retry of the same Runner entries must be a no-op.
          yield* transcripts.append({
            stepAttemptId: interleavedAttemptId,
            entries: [
              { sequence: 1, event: { kind: 'message', role: 'assistant', text: 'first-retry' } },
              { sequence: 2, event: { kind: 'message', role: 'assistant', text: 'second-retry' } }
            ]
          })

          const t2 = yield* transcripts.appendNext({
            stepAttemptId: interleavedAttemptId,
            event: { kind: 'terminal_opened', mode: 'attach', runnerId: personalRunnerId },
            authorUserId: memberId
          })

          expect(t2).toBe(4)

          yield* transcripts.append({
            stepAttemptId: interleavedAttemptId,
            entries: [
              { sequence: 3, event: { kind: 'message', role: 'assistant', text: 'third' } },
              { sequence: 4, event: { kind: 'message', role: 'assistant', text: 'fourth' } }
            ]
          })

          // Trailing terminal_opened must not pollute the Runner resume sequence cursor.
          const t3 = yield* transcripts.appendNext({
            stepAttemptId: interleavedAttemptId,
            event: { kind: 'terminal_opened', mode: 'shell', runnerId: personalRunnerId },
            authorUserId: memberId
          })

          expect(t3).toBe(7)

          const rows = yield* db
            .select({
              sequence: transcriptEntries.sequence,
              runnerSequence: transcriptEntries.runnerSequence,
              event: transcriptEntries.eventJson
            })
            .from(transcriptEntries)
            .where(eq(transcriptEntries.stepAttemptId, interleavedAttemptId))
            .orderBy(asc(transcriptEntries.sequence))

          expect(rows).toEqual([
            {
              sequence: 1,
              runnerSequence: null,
              event: { kind: 'terminal_opened', mode: 'shell', runnerId: personalRunnerId }
            },
            { sequence: 2, runnerSequence: 1, event: { kind: 'message', role: 'assistant', text: 'first' } },
            { sequence: 3, runnerSequence: 2, event: { kind: 'message', role: 'assistant', text: 'second' } },
            {
              sequence: 4,
              runnerSequence: null,
              event: { kind: 'terminal_opened', mode: 'attach', runnerId: personalRunnerId }
            },
            { sequence: 5, runnerSequence: 3, event: { kind: 'message', role: 'assistant', text: 'third' } },
            { sequence: 6, runnerSequence: 4, event: { kind: 'message', role: 'assistant', text: 'fourth' } },
            {
              sequence: 7,
              runnerSequence: null,
              event: { kind: 'terminal_opened', mode: 'shell', runnerId: personalRunnerId }
            }
          ])

          const [resumeCursor] = yield* db
            .select({ sequence: transcriptEntries.runnerSequence })
            .from(transcriptEntries)
            .where(
              and(
                eq(transcriptEntries.stepAttemptId, interleavedAttemptId),
                isNotNull(transcriptEntries.runnerSequence)
              )
            )
            .orderBy(desc(transcriptEntries.runnerSequence))
            .limit(1)

          expect(resumeCursor?.sequence).toBe(4)
        })
      )
    })
  )

  it.effect('handles concurrent appendNext and append calls without PK errors or lost events', () =>
    Effect.gen(function* () {
      const { memberId, personalRunnerId, concurrentAttemptId } = yield* seeded

      yield* inApp(
        Effect.gen(function* () {
          const transcripts = yield* TranscriptStore
          const db = yield* KitmanDb

          const runnerWrites = Array.from({ length: 10 }, (_, index) =>
            transcripts.append({
              stepAttemptId: concurrentAttemptId,
              entries: [
                { sequence: index + 1, event: { kind: 'message', role: 'assistant', text: `msg-${index + 1}` } }
              ]
            })
          )

          const terminalWrites = Array.from({ length: 5 }, (_, index) =>
            transcripts.appendNext({
              stepAttemptId: concurrentAttemptId,
              event: {
                kind: 'terminal_opened',
                mode: index % 2 === 0 ? 'shell' : 'attach',
                runnerId: personalRunnerId
              },
              authorUserId: memberId
            })
          )

          yield* Effect.all([...runnerWrites, ...terminalWrites], { concurrency: 'unbounded' })

          // Replaying every Runner entry after concurrent writes must keep the row count unchanged.
          yield* transcripts.append({
            stepAttemptId: concurrentAttemptId,
            entries: Array.from({ length: 10 }, (_, index) => ({
              sequence: index + 1,
              event: { kind: 'message', role: 'assistant', text: `dup-${index + 1}` }
            }))
          })

          const rows = yield* db
            .select({
              sequence: transcriptEntries.sequence,
              runnerSequence: transcriptEntries.runnerSequence,
              event: transcriptEntries.eventJson
            })
            .from(transcriptEntries)
            .where(eq(transcriptEntries.stepAttemptId, concurrentAttemptId))
            .orderBy(asc(transcriptEntries.sequence))

          expect(rows).toHaveLength(15)
          expect(rows.filter(row => row.event.kind === 'terminal_opened')).toHaveLength(5)
          expect(rows.filter(row => row.event.kind === 'message')).toHaveLength(10)
          expect(
            rows
              .filter(row => row.runnerSequence !== null)
              .map(row => row.runnerSequence)
              .sort((a, b) => (a ?? 0) - (b ?? 0))
          ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        })
      )
    })
  )

  it.effect('keeps legacy null-runner_sequence rows in the resume cursor while excluding terminal_opened rows', () =>
    Effect.gen(function* () {
      const { otherWorkspaceId, otherSharedRunnerId, memberId } = yield* seeded

      yield* inApp(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const store = yield* ProgramRunStore
          const nowMs = wallClockMillis()
          const now = toDate(nowMs)
          const earlier = toDate(nowMs - 10_000)
          const teamId = `${otherWorkspaceId}-cursor-team`
          const kitVersionId = `${otherWorkspaceId}-cursor-kit-version`
          const bundleDigest = '0'.repeat(64)
          const runId = `${otherWorkspaceId}-cursor-run`
          const terminalOnlyAttemptId = `${otherWorkspaceId}-terminal-only`
          const legacyAttemptId = `${otherWorkspaceId}-legacy-cursor`

          yield* db.insert(runnerReplicas).values({
            id: `${otherSharedRunnerId}-replica`,
            workspaceId: otherWorkspaceId,
            runnerId: otherSharedRunnerId,
            name: `${otherSharedRunnerId}-replica`,
            status: 'active',
            healthStatus: 'healthy',
            drainState: 'accepting',
            capacityJson: { ioConcurrency: 2, computeConcurrency: 1 },
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now
          })

          yield* db
            .insert(teams)
            .values({ id: teamId, organizationId: otherWorkspaceId, name: teamId, createdAt: now, updatedAt: now })

          yield* db
            .insert(kitBundles)
            .values({ digest: bundleDigest, bundle: Buffer.alloc(0) })
            .onConflictDoNothing()

          yield* db.insert(kitVersions).values({
            id: kitVersionId,
            workspaceId: otherWorkspaceId,
            number: 1,
            bundleDigest,
            declarationsJson: {},
            protocolVersion: 1,
            clean: true,
            deployedByActorType: 'human',
            deployedByActorId: memberId,
            deployedAt: earlier,
            status: 'removed'
          })

          yield* db.insert(runs).values({
            id: runId,
            workspaceId: otherWorkspaceId,
            teamId,
            loopId: 'run-terminal-cursor',
            kitVersionId,
            kitBundleDigest: bundleDigest,
            triggerJson: {
              event: 'manual.requested',
              eventId: createId(),
              occurredAt: toIso(nowMs),
              metadata: { requestedByUserId: memberId }
            },
            // SAFETY: nothing here reads the Run's state.
            stateJson: {} as never,
            resourceVersion: 1,
            claimable: false,
            status: 'running',
            createdAt: earlier,
            updatedAt: earlier
          })

          const makeLaunch = () => ({
            role: 'worker' as const,
            agentId: 'worker',
            harness: 'pi',
            prompt: 'Work',
            outputSchema: { type: 'object' as const }
          })

          yield* db.insert(stepAttempts).values([
            {
              id: terminalOnlyAttemptId,
              workspaceId: otherWorkspaceId,
              teamId,
              runId,
              stepKey: terminalOnlyAttemptId,
              sequence: 0,
              required: true,
              attempt: 1,
              status: 'waiting',
              inputManifestJson: { manifestVersion: 1, assembledAt: toIso(nowMs), entries: [] },
              executionJson: { agent: { id: 'worker' }, metadata: {} },
              deferredName: `step/${terminalOnlyAttemptId}`,
              checkout: 'none',
              launchJson: makeLaunch(),
              createdAt: earlier,
              updatedAt: earlier
            },
            {
              id: legacyAttemptId,
              workspaceId: otherWorkspaceId,
              teamId,
              runId,
              stepKey: legacyAttemptId,
              sequence: 1,
              required: true,
              attempt: 1,
              status: 'waiting',
              inputManifestJson: { manifestVersion: 1, assembledAt: toIso(nowMs), entries: [] },
              executionJson: { agent: { id: 'worker' }, metadata: {} },
              deferredName: `step/${legacyAttemptId}`,
              checkout: 'none',
              launchJson: makeLaunch(),
              createdAt: now,
              updatedAt: now
            }
          ])

          yield* db.insert(workUnits).values([
            {
              id: terminalOnlyAttemptId,
              workspaceId: otherWorkspaceId,
              teamId,
              runId,
              kind: 'agent_step',
              resourceClass: 'io',
              rootRunCreatedAt: earlier,
              createdAt: earlier,
              updatedAt: earlier
            },
            {
              id: legacyAttemptId,
              workspaceId: otherWorkspaceId,
              teamId,
              runId,
              kind: 'agent_step',
              resourceClass: 'io',
              rootRunCreatedAt: earlier,
              createdAt: now,
              updatedAt: now
            }
          ])

          yield* db.insert(transcriptEntries).values([
            {
              stepAttemptId: terminalOnlyAttemptId,
              sequence: 3,
              runnerSequence: null,
              runId,
              workspaceId: otherWorkspaceId,
              eventJson: { kind: 'terminal_opened', mode: 'shell', runnerId: otherSharedRunnerId }
            },
            {
              stepAttemptId: legacyAttemptId,
              sequence: 7,
              runnerSequence: null,
              runId,
              workspaceId: otherWorkspaceId,
              eventJson: { kind: 'lifecycle', state: 'started' }
            },
            {
              stepAttemptId: legacyAttemptId,
              sequence: 8,
              runnerSequence: null,
              runId,
              workspaceId: otherWorkspaceId,
              eventJson: { kind: 'terminal_opened', mode: 'attach', runnerId: otherSharedRunnerId }
            }
          ])

          const terminalOnlyClaim = yield* store.claimAgentStep({
            workspaceId: otherWorkspaceId,
            teamIds: [teamId],
            runnerId: otherSharedRunnerId,
            runnerReplicaId: `${otherSharedRunnerId}-replica`,
            pool: 'io',
            capacitySlot: 'cursor-slot-1',
            leaseDurationSeconds: 60,
            harnesses: ['pi'],
            sandboxBackends: ['host'],
            idempotencyKey: createId()
          })

          expect(terminalOnlyClaim?.attempt.id).toBe(terminalOnlyAttemptId)
          expect(terminalOnlyClaim?.transcriptSequence).toBeUndefined()

          const legacyClaim = yield* store.claimAgentStep({
            workspaceId: otherWorkspaceId,
            teamIds: [teamId],
            runnerId: otherSharedRunnerId,
            runnerReplicaId: `${otherSharedRunnerId}-replica`,
            pool: 'io',
            capacitySlot: 'cursor-slot-2',
            leaseDurationSeconds: 60,
            harnesses: ['pi'],
            sandboxBackends: ['host'],
            idempotencyKey: createId()
          })

          expect(legacyClaim?.attempt.id).toBe(legacyAttemptId)
          expect(legacyClaim?.transcriptSequence).toBe(7)
        })
      )
    })
  )
})
