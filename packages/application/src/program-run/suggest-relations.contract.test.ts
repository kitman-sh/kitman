import { afterAll, describe, expect, it } from '@effect/vitest'
import {
  createId,
  journalSuccess,
  SimilarResult as SimilarResultSchema,
  SuggestRelationsRequest,
  SuggestRelationsResult,
  type SimilarResult as SimilarResultType
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { WhenClause } from '@kitman/core/kit-declarations'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  events,
  members,
  organizations,
  relationSuggestions,
  runJournalActivities,
  runnerReplicas,
  runners,
  runs,
  teamMembers,
  teamWhenClauses,
  users,
  workflowStates
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import {
  type MissionGate,
  type Notifications,
  TaskCommands,
  type TaskProgress,
  TeamCommands
} from '@kitman/tasks/application'
import { TeamKey, UserId, WorkflowStateId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { SuggestRelationsStep } from '@kitman-sh/sdk/loop'
import dedupe from '../../../../kits/software-engineering/src/dedupe'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { KitmanDb, KitmanDbLive } from '../db'
import { deployedLoop } from '../deployed-loop.test-support'
import {
  ProgramRunStore,
  ProgramRunStoreLive,
  similarJournalName,
  suggestRelationsJournalName,
  suggestRelationsStore
} from '../program-run.store'
import { upsertRelationSuggestionIn } from '../relation-suggestions'
import { TaskEventAdmissionLive } from '../task-events'
import { type ProgramLease, storeContext } from './shared'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `sr-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const randomTeamKey = (lead: string) =>
  TeamKey.make(
    `${lead}${createId()
      .slice(0, 4)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, 'X')}`
  )

const encodeSimilarJson = (page: SimilarResultType) =>
  Schema.encodeEffect(Schema.toCodecJson(SimilarResultSchema))(page)

const encodeSuggestResultJson = (res: SuggestRelationsResult) =>
  Schema.encodeEffect(Schema.toCodecJson(SuggestRelationsResult))(res)

const encodeWhenJson = (clauses: NonNullable<typeof dedupe.when>) =>
  Schema.decodeEffect(Schema.Array(WhenClause))(clauses).pipe(
    Effect.flatMap(Schema.encodeEffect(Schema.toCodecJson(Schema.Array(WhenClause))))
  )

const recordJournal = (
  db: KitmanDb['Service'],
  input: { readonly runId: string; readonly name: string; readonly value: JsonValue }
) =>
  db.insert(runJournalActivities).values({
    runId: input.runId,
    name: input.name,
    attempt: 1,
    exitJson: journalSuccess(input.value),
    createdAt: toDate(wallClockMillis())
  })

describe('SuggestRelationsStep SDK contract', () => {
  it('uses @kitman/core SuggestRelationsRequest and SuggestRelationsResult directly', () => {
    expect(SuggestRelationsStep.id).toBe('suggestRelations')
    expect(SuggestRelationsStep.kind).toBe('suggest_relations')
    expect(SuggestRelationsStep.capability).toBeUndefined()
    expect(SuggestRelationsStep.request).toBe(SuggestRelationsRequest)
    expect(SuggestRelationsStep.result).toBe(SuggestRelationsResult)
  })
})

contract('KIT-886 suggestRelations host step and triage events on real Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))
  const programRunLayer = ProgramRunStoreLive.pipe(Layer.provide(Layer.merge(database, tasksLayer)))

  const runtime = ManagedRuntime.make(Layer.mergeAll(database, client, tasksLayer, programRunLayer))

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      KitmanDb | TeamCommands | ProgramRunStore | TaskCommands | MissionGate | Notifications | TaskProgress
    >
  ) => runtime.runPromise(effect)

  afterAll(() => runtime.dispose())

  const seedFixture = (label: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamCommands = yield* TeamCommands
      const taskCommands = yield* TaskCommands
      const store = yield* ProgramRunStore

      const now = toDate('2026-12-31T20:00:00.000Z')
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`
      const otherWorkspaceId = `${prefix}-other-${label}-${createId().slice(0, 5)}`
      const ada = `${workspaceId}-ada`
      const loopId = `${workspaceId}-loop`
      const hostId = `${workspaceId}-host`
      const runnerId = `${workspaceId}-runner`
      const replicaId = `${workspaceId}-replica`
      const agentId = `${workspaceId}-agent`

      for (const ws of [workspaceId, otherWorkspaceId]) {
        yield* db.insert(organizations).values({
          id: ws,
          name: `KIT-886 Test WS ${ws}`,
          slug: ws,
          createdAt: now
        })
      }

      yield* db.insert(users).values({
        id: ada,
        name: ada,
        email: `${ada}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now
      })

      for (const ws of [workspaceId, otherWorkspaceId]) {
        yield* db.insert(members).values({
          id: `${ada}-${ws}-mem`,
          organizationId: ws,
          userId: ada,
          role: 'owner',
          createdAt: now
        })
      }

      const adaActor: Actor = { type: 'human', id: UserId.make(ada) }

      const team = yield* teamCommands.create({
        workspaceId,
        key: randomTeamKey('D'),
        name: `Dedupe ${label}`,
        creator: UserId.make(ada),
        actor: adaActor
      })

      const otherTeam = yield* teamCommands.create({
        workspaceId: otherWorkspaceId,
        key: randomTeamKey('O'),
        name: `Other ${label}`,
        creator: UserId.make(ada),
        actor: adaActor
      })

      yield* db.insert(teamMembers).values([
        { id: `${team.id}-${ada}`, teamId: team.id, userId: ada, createdAt: now },
        { id: `${otherTeam.id}-${ada}`, teamId: otherTeam.id, userId: ada, createdAt: now }
      ])

      yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
      yield* db.insert(agents).values({
        id: agentId,
        name: agentId,
        hostId,
        mode: 'autonomous',
        publicKey: '{}',
        metadata: encodeJsonStringSync({ workspaceId, runnerId }),
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: agentId,
        scopeKind: 'workspace',
        teamAccessMode: 'all',
        name: runnerId,
        status: 'active',
        capabilitiesJson: {
          harnesses: [],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: [],
          resourceLimits: {},
          profile: true
        },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runnerReplicas).values({
        id: replicaId,
        workspaceId,
        runnerId,
        name: replicaId,
        status: 'active' as const,
        healthStatus: 'healthy' as const,
        drainState: 'accepting' as const,
        capacityJson: { ioConcurrency: 2, computeConcurrency: 2 },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })

      yield* deployedLoop({
        workspaceId,
        digest: digestSha256(loopId, 'hex'),
        loopSlug: loopId,
        manifest: {
          id: loopId,
          capabilities: [],
          checkout: 'none'
        },
        bundle: 'suggest-relations-test'
      })

      const seedTask = yield* taskCommands.create({
        workspaceId,
        teamId: team.id,
        title: 'Safari login crash',
        origin: { kind: 'manual' },
        actor: adaActor
      })

      const candDup = yield* taskCommands.create({
        workspaceId,
        teamId: team.id,
        title: 'Login fails in Safari',
        origin: { kind: 'manual' },
        actor: adaActor
      })

      const candRel = yield* taskCommands.create({
        workspaceId,
        teamId: team.id,
        title: 'Session cookie expires',
        origin: { kind: 'manual' },
        actor: adaActor
      })

      const candDismissed = yield* taskCommands.create({
        workspaceId,
        teamId: team.id,
        title: 'Old dismissed candidate',
        origin: { kind: 'manual' },
        actor: adaActor
      })

      const candAccepted = yield* taskCommands.create({
        workspaceId,
        teamId: team.id,
        title: 'Old accepted candidate',
        origin: { kind: 'manual' },
        actor: adaActor
      })

      const candOtherRun = yield* taskCommands.create({
        workspaceId,
        teamId: team.id,
        title: 'Returned only by other run',
        origin: { kind: 'manual' },
        actor: adaActor
      })

      const foreignTask = yield* taskCommands.create({
        workspaceId: otherWorkspaceId,
        teamId: otherTeam.id,
        title: 'Foreign workspace task',
        origin: { kind: 'manual' },
        actor: adaActor
      })

      const admitAndClaim = () =>
        Effect.gen(function* () {
          const admitted = yield* store.admit({
            workspaceId,
            teamId: team.id,
            loop: loopId,
            input: {},
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada
          })

          const claimed = yield* store.claimOrchestration({
            workspaceId,
            teamIds: [team.id],
            runnerId,
            runnerReplicaId: replicaId,
            capacitySlot: `slot-${createId().slice(0, 6)}`,
            idempotencyKey: createId(),
            leaseDurationSeconds: 60
          })

          if (claimed === undefined || claimed.runId !== admitted.id) {
            return yield* Effect.die(`Expected to claim orchestration for ${admitted.id}`)
          }

          const lease: ProgramLease = {
            workUnitId: claimed.id,
            leaseOwnerId: claimed.lease.leaseOwnerId,
            runnerReplicaId: claimed.lease.runnerReplicaId,
            leaseId: claimed.lease.leaseId,
            attempt: claimed.lease.attempt,
            fencingToken: claimed.lease.fencingToken,
            capacitySlot: claimed.lease.capacitySlot
          }

          return { runId: admitted.id, lease }
        })

      return {
        db,
        store,
        teamCommands,
        taskCommands,
        workspaceId,
        teamId: team.id,
        ada,
        adaActor,
        seedTask,
        candDup,
        candRel,
        candDismissed,
        candAccepted,
        candOtherRun,
        foreignTask,
        admitAndClaim
      }
    })

  it.effect(
    'writes source=run suggestions, preserves accepted/dismissed rows, enforces journaled similar refs and lease, and replays idempotently',
    () =>
      Effect.promise(() =>
        run(
          Effect.gen(function* () {
            const fx = yield* seedFixture('main')
            const caller = yield* fx.admitAndClaim()
            const otherRun = yield* fx.admitAndClaim()
            const now = toDate('2026-12-31T20:05:00.000Z')

            // Pre-seed accepted and dismissed rows that MUST never be reopened.
            yield* fx.db.insert(relationSuggestions).values([
              {
                id: createId(),
                workspaceId: fx.workspaceId,
                taskId: fx.seedTask.id,
                candidateTaskId: fx.candDismissed.id,
                source: 'similar',
                verdict: null,
                reason: null,
                state: 'dismissed',
                decidedBy: fx.ada,
                decidedAt: now,
                createdAt: now,
                updatedAt: now
              },
              {
                id: createId(),
                workspaceId: fx.workspaceId,
                taskId: fx.seedTask.id,
                candidateTaskId: fx.candAccepted.id,
                source: 'similar',
                verdict: 'related',
                reason: 'Earlier acceptance',
                state: 'accepted',
                decidedBy: fx.ada,
                decidedAt: now,
                createdAt: now,
                updatedAt: now
              }
            ])

            const memoryRef = `mem-${createId()}`

            // Journal similar refs for caller's Run (4 task candidates + 1 non-task memory ref).
            yield* recordJournal(fx.db, {
              runId: caller.runId,
              name: similarJournalName('similar'),
              value: yield* encodeSimilarJson({
                mode: 'lexical_only',
                lexicalReason: 'no_embedder',
                pageInfo: { limit: 24, hasNextPage: false },
                items: [
                  {
                    kind: 'task',
                    id: fx.candDup.id,
                    title: fx.candDup.title,
                    owner: { kind: 'team', teamId: fx.teamId },
                    link: `/work/tasks/${fx.candDup.key}`,
                    matchedBy: 'lexical',
                    rank: 1
                  },
                  {
                    kind: 'task',
                    id: fx.candRel.id,
                    title: fx.candRel.title,
                    owner: { kind: 'team', teamId: fx.teamId },
                    link: `/work/tasks/${fx.candRel.key}`,
                    matchedBy: 'lexical',
                    rank: 2
                  },
                  {
                    kind: 'task',
                    id: fx.candDismissed.id,
                    title: fx.candDismissed.title,
                    owner: { kind: 'team', teamId: fx.teamId },
                    link: `/work/tasks/${fx.candDismissed.key}`,
                    matchedBy: 'lexical',
                    rank: 3
                  },
                  {
                    kind: 'task',
                    id: fx.candAccepted.id,
                    title: fx.candAccepted.title,
                    owner: { kind: 'team', teamId: fx.teamId },
                    link: `/work/tasks/${fx.candAccepted.key}`,
                    matchedBy: 'lexical',
                    rank: 4
                  },
                  {
                    kind: 'task',
                    id: fx.seedTask.id,
                    title: fx.seedTask.title,
                    owner: { kind: 'team', teamId: fx.teamId },
                    link: `/work/tasks/${fx.seedTask.key}`,
                    matchedBy: 'lexical',
                    rank: 5
                  },
                  {
                    kind: 'memory',
                    id: memoryRef,
                    title: 'Some memory',
                    owner: { kind: 'team', teamId: fx.teamId },
                    link: '/memories/x',
                    matchedBy: 'lexical',
                    rank: 6
                  },
                  {
                    kind: 'task',
                    id: fx.foreignTask.id,
                    title: fx.foreignTask.title,
                    owner: { kind: 'team', teamId: fx.teamId },
                    link: `/work/tasks/${fx.foreignTask.key}`,
                    matchedBy: 'lexical',
                    rank: 7
                  }
                ]
              })
            })

            // Journal candOtherRun ONLY on otherRun.
            yield* recordJournal(fx.db, {
              runId: otherRun.runId,
              name: similarJournalName('similar'),
              value: yield* encodeSimilarJson({
                mode: 'lexical_only',
                lexicalReason: 'no_embedder',
                pageInfo: { limit: 24, hasNextPage: false },
                items: [
                  {
                    kind: 'task',
                    id: fx.candOtherRun.id,
                    title: fx.candOtherRun.title,
                    owner: { kind: 'team', teamId: fx.teamId },
                    link: `/work/tasks/${fx.candOtherRun.key}`,
                    matchedBy: 'lexical',
                    rank: 1
                  }
                ]
              })
            })

            // Stale lease is refused.
            const staleError = yield* Effect.flip(
              fx.store.suggestRelations(
                { ...caller.lease, fencingToken: `${caller.lease.fencingToken}-stale` },
                {
                  step: 'stale',
                  input: {
                    taskId: fx.seedTask.id,
                    suggestions: [{ candidateTaskId: fx.candDup.id, verdict: 'duplicate_of', reason: 'Nope' }]
                  }
                }
              )
            )

            expect(staleError).toMatchObject({ code: 'stale_lease' })

            // Non-journaled candidate, other-Run candidate, non-task memory ref, self-suggestion, and foreign task are refused.
            const refusedFabricated = yield* Effect.flip(
              fx.store.suggestRelations(caller.lease, {
                step: 'bad-fake',
                input: {
                  taskId: fx.seedTask.id,
                  suggestions: [
                    { candidateTaskId: fx.candDup.id, verdict: 'duplicate_of', reason: 'Should roll back' },
                    { candidateTaskId: 'no-such-task', verdict: 'related', reason: 'Fabricated' }
                  ]
                }
              })
            )

            const refusedOtherRun = yield* Effect.flip(
              fx.store.suggestRelations(caller.lease, {
                step: 'bad-other-run',
                input: {
                  taskId: fx.seedTask.id,
                  suggestions: [{ candidateTaskId: fx.candOtherRun.id, verdict: 'related', reason: 'Other run' }]
                }
              })
            )

            const refusedMemory = yield* Effect.flip(
              fx.store.suggestRelations(caller.lease, {
                step: 'bad-memory',
                input: {
                  taskId: fx.seedTask.id,
                  suggestions: [{ candidateTaskId: memoryRef, verdict: 'related', reason: 'Not a task' }]
                }
              })
            )

            const refusedSelf = yield* Effect.flip(
              fx.store.suggestRelations(caller.lease, {
                step: 'bad-self',
                input: {
                  taskId: fx.seedTask.id,
                  suggestions: [{ candidateTaskId: fx.seedTask.id, verdict: 'duplicate_of', reason: 'Self' }]
                }
              })
            )

            const refusedForeign = yield* Effect.flip(
              fx.store.suggestRelations(caller.lease, {
                step: 'bad-foreign',
                input: {
                  taskId: fx.foreignTask.id,
                  suggestions: [{ candidateTaskId: fx.candDup.id, verdict: 'related', reason: 'Foreign' }]
                }
              })
            )

            const refusedForeignCandidate = yield* Effect.flip(
              fx.store.suggestRelations(caller.lease, {
                step: 'bad-foreign-candidate',
                input: {
                  taskId: fx.seedTask.id,
                  suggestions: [{ candidateTaskId: fx.foreignTask.id, verdict: 'related', reason: 'Foreign candidate' }]
                }
              })
            )

            const refusedDuplicateCandidate = yield* Effect.flip(
              fx.store.suggestRelations(caller.lease, {
                step: 'bad-duplicate-candidate',
                input: {
                  taskId: fx.seedTask.id,
                  suggestions: [
                    { candidateTaskId: fx.candDup.id, verdict: 'duplicate_of', reason: 'First' },
                    { candidateTaskId: fx.candDup.id, verdict: 'related', reason: 'Duplicate' }
                  ]
                }
              })
            )

            expect(refusedFabricated).toMatchObject({ code: 'step_refused' })
            expect(refusedOtherRun).toMatchObject({ code: 'step_refused' })
            expect(refusedMemory).toMatchObject({ code: 'step_refused' })
            expect(refusedSelf).toMatchObject({ code: 'invalid_relation_suggestion' })
            expect(refusedForeign).toMatchObject({ code: 'step_refused' })
            expect(refusedForeignCandidate).toMatchObject({ code: 'step_refused' })
            expect(refusedDuplicateCandidate).toMatchObject({ code: 'step_refused' })

            // Atomicity: the valid candDup in refusedFabricated was rolled back.
            const afterRefusals = yield* fx.db
              .select()
              .from(relationSuggestions)
              .where(
                and(
                  eq(relationSuggestions.taskId, fx.seedTask.id),
                  eq(relationSuggestions.candidateTaskId, fx.candDup.id)
                )
              )

            expect(afterRefusals).toEqual([])

            // Valid call writes open rows and preserves accepted/dismissed rows.
            const written = yield* fx.store.suggestRelations(caller.lease, {
              step: 'suggest-relations',
              input: {
                taskId: fx.seedTask.id,
                suggestions: [
                  { candidateTaskId: fx.candDup.id, verdict: 'duplicate_of', reason: 'Same Safari login crash' },
                  { candidateTaskId: fx.candRel.id, verdict: 'related', reason: 'Both touch session auth' },
                  { candidateTaskId: fx.candDismissed.id, verdict: 'duplicate_of', reason: 'Should stay dismissed' },
                  { candidateTaskId: fx.candAccepted.id, verdict: 'distinct', reason: 'Should stay accepted' }
                ]
              }
            })

            expect(written).toEqual({
              suggestions: [
                {
                  candidateTaskId: fx.candDup.id,
                  verdict: 'duplicate_of',
                  reason: 'Same Safari login crash',
                  state: 'open'
                },
                {
                  candidateTaskId: fx.candRel.id,
                  verdict: 'related',
                  reason: 'Both touch session auth',
                  state: 'open'
                },
                {
                  candidateTaskId: fx.candDismissed.id,
                  verdict: null,
                  reason: null,
                  state: 'dismissed'
                },
                {
                  candidateTaskId: fx.candAccepted.id,
                  verdict: 'related',
                  reason: 'Earlier acceptance',
                  state: 'accepted'
                }
              ]
            })

            const storedRows = yield* fx.db
              .select()
              .from(relationSuggestions)
              .where(eq(relationSuggestions.taskId, fx.seedTask.id))

            const byCandidate = new Map(storedRows.map(row => [row.candidateTaskId, row]))

            expect(byCandidate.get(fx.candDup.id)).toMatchObject({
              source: 'run',
              runId: caller.runId,
              step: 'suggest-relations',
              verdict: 'duplicate_of',
              reason: 'Same Safari login crash',
              state: 'open'
            })
            expect(byCandidate.get(fx.candDismissed.id)).toMatchObject({
              source: 'similar',
              runId: null,
              step: null,
              verdict: null,
              reason: null,
              state: 'dismissed',
              decidedBy: fx.ada
            })
            expect(byCandidate.get(fx.candAccepted.id)).toMatchObject({
              source: 'similar',
              runId: null,
              step: null,
              verdict: 'related',
              reason: 'Earlier acceptance',
              state: 'accepted',
              decidedBy: fx.ada
            })

            // Journal the result and verify replay returns journaled result without calling upsert again.
            yield* recordJournal(fx.db, {
              runId: caller.runId,
              name: suggestRelationsJournalName('suggest-relations'),
              value: yield* encodeSuggestResultJson(written)
            })

            let upsertCalls = 0
            const ctx = yield* storeContext

            const spied = suggestRelationsStore(ctx, {
              upsert: (db, input) => {
                upsertCalls += 1

                return upsertRelationSuggestionIn(db, input)
              }
            })

            const replayed = yield* spied.suggestRelations(caller.lease, {
              step: 'suggest-relations',
              input: {
                taskId: fx.seedTask.id,
                suggestions: [{ candidateTaskId: fx.candDup.id, verdict: 'distinct', reason: 'Changed on replay' }]
              }
            })

            expect(upsertCalls).toBe(0)
            expect(replayed).toEqual(written)
          })
        )
      )
  )

  it.effect('emits previousCategory on task.state_changed and emits no event when editing title in Triage', () =>
    Effect.promise(() =>
      run(
        Effect.gen(function* () {
          const fx = yield* seedFixture('events')

          const [triageState] = yield* fx.db
            .select({ id: workflowStates.id })
            .from(workflowStates)
            .where(and(eq(workflowStates.teamId, fx.teamId), eq(workflowStates.category, 'triage')))
            .limit(1)

          if (triageState === undefined) {
            return yield* Effect.die('Expected team to have a triage workflow state')
          }

          // Move seedTask to Triage -> emits task.state_changed with previousCategory != triage and stateCategory = triage.
          const moved = yield* fx.taskCommands.changeState({
            workspaceId: fx.workspaceId,
            taskId: fx.seedTask.id,
            stateId: WorkflowStateId.make(triageState.id),
            actor: fx.adaActor
          })

          // Editing title while in Triage emits no event.
          yield* fx.taskCommands.edit({
            workspaceId: fx.workspaceId,
            taskId: fx.seedTask.id,
            title: 'Safari login crash (updated)',
            actor: fx.adaActor
          })

          const admitted = yield* fx.db
            .select({ eventType: events.eventType, data: events.payloadJson })
            .from(events)
            .where(eq(events.workspaceId, fx.workspaceId))
            .orderBy(asc(events.occurredAt), asc(events.createdAt), asc(events.id))

          const stateChanges = admitted.filter(event => event.eventType === 'task.state_changed')

          expect(stateChanges).toHaveLength(1)
          expect(stateChanges[0]?.data).toMatchObject({
            taskId: fx.seedTask.id,
            teamId: fx.teamId,
            previousCategory: fx.seedTask.stateCategory,
            stateCategory: moved.stateCategory
          })
          expect(moved.stateCategory).toBe('triage')
          expect(fx.seedTask.stateCategory).not.toBe('triage')
        })
      )
    )
  )

  it.effect(
    'starts no dedupe Run while off by default, and once opted in starts only on creation in Triage or transition into Triage',
    () =>
      Effect.promise(() =>
        run(
          Effect.gen(function* () {
            const fx = yield* seedFixture('triggers')
            const dedupeLoopId = `${fx.workspaceId}-dedupe`
            const now = toDate('2026-12-31T20:10:00.000Z')

            yield* deployedLoop({
              workspaceId: fx.workspaceId,
              deployedForUserId: fx.ada,
              digest: digestSha256(dedupeLoopId, 'hex'),
              loopSlug: dedupeLoopId,
              manifest: {
                id: dedupeLoopId,
                capabilities: ['agent_work'],
                checkout: 'none',
                input: {
                  type: 'object',
                  properties: { taskId: { type: 'string' }, teamId: { type: 'string' } },
                  required: ['taskId']
                },
                when: yield* encodeWhenJson(dedupe.when ?? [])
              },
              bundle: 'dedupe-trigger-test'
            })

            const [triageState] = yield* fx.db
              .select({ id: workflowStates.id })
              .from(workflowStates)
              .where(and(eq(workflowStates.teamId, fx.teamId), eq(workflowStates.category, 'triage')))
              .limit(1)

            if (triageState === undefined) {
              return yield* Effect.die('Expected team to have a triage workflow state')
            }

            // With Loop off (default), moving a Task into Triage starts NO Run.
            yield* fx.taskCommands.changeState({
              workspaceId: fx.workspaceId,
              taskId: fx.seedTask.id,
              stateId: WorkflowStateId.make(triageState.id),
              actor: fx.adaActor
            })

            const runsWhileOff = yield* fx.db
              .select()
              .from(runs)
              .where(and(eq(runs.workspaceId, fx.workspaceId), eq(runs.loopId, dedupeLoopId)))

            expect(runsWhileOff).toEqual([])

            // Turn on both when clauses for the Team.
            for (const eventType of ['task.created', 'task.state_changed']) {
              yield* fx.db.insert(teamWhenClauses).values({
                teamId: fx.teamId,
                workspaceId: fx.workspaceId,
                loopSlug: dedupeLoopId,
                eventType,
                on: true,
                changedByUserId: fx.ada,
                updatedAt: now
              })
            }

            // 1) Task created in Triage starts a Run.
            const createdInTriage = yield* fx.taskCommands.create({
              workspaceId: fx.workspaceId,
              teamId: fx.teamId,
              title: 'Created in triage',
              stateId: WorkflowStateId.make(triageState.id),
              origin: { kind: 'manual' },
              actor: fx.adaActor
            })

            // 2) Editing title in Triage starts NO Run.
            yield* fx.taskCommands.edit({
              workspaceId: fx.workspaceId,
              taskId: createdInTriage.id,
              title: 'Created in triage (edited)',
              actor: fx.adaActor
            })

            // 3) Task moved into Triage from non-triage starts a Run.
            yield* fx.taskCommands.changeState({
              workspaceId: fx.workspaceId,
              taskId: fx.candDup.id,
              stateId: WorkflowStateId.make(triageState.id),
              actor: fx.adaActor
            })

            // 4) Triage -> Triage state change (moving a Task already in Triage to this Team's Triage) starts NO Run.
            const sourceTeam = yield* fx.teamCommands.create({
              workspaceId: fx.workspaceId,
              key: randomTeamKey('S'),
              name: 'Source Triage Team',
              creator: UserId.make(fx.ada),
              actor: fx.adaActor
            })

            const [sourceTriageState] = yield* fx.db
              .select({ id: workflowStates.id })
              .from(workflowStates)
              .where(and(eq(workflowStates.teamId, sourceTeam.id), eq(workflowStates.category, 'triage')))
              .limit(1)

            if (sourceTriageState === undefined) {
              return yield* Effect.die('Expected source team to have a triage workflow state')
            }

            const alreadyInTriage = yield* fx.taskCommands.create({
              workspaceId: fx.workspaceId,
              teamId: sourceTeam.id,
              title: 'Already in triage on source team',
              stateId: WorkflowStateId.make(sourceTriageState.id),
              origin: { kind: 'manual' },
              actor: fx.adaActor
            })

            const movedAcrossTeams = yield* fx.taskCommands.moveToTeam({
              workspaceId: fx.workspaceId,
              taskId: alreadyInTriage.id,
              teamId: fx.teamId,
              actor: fx.adaActor
            })

            expect(movedAcrossTeams.teamId).toBe(fx.teamId)
            expect(movedAcrossTeams.stateCategory).toBe('triage')

            const hasTaskId = Schema.is(Schema.Struct({ taskId: Schema.String }))

            const triageToTriageEvents = (yield* fx.db
              .select({ data: events.payloadJson })
              .from(events)
              .where(and(eq(events.workspaceId, fx.workspaceId), eq(events.eventType, 'task.state_changed')))).filter(
              row => hasTaskId(row.data) && row.data.taskId === alreadyInTriage.id
            )

            expect(triageToTriageEvents).toHaveLength(1)
            expect(triageToTriageEvents[0]?.data).toMatchObject({
              taskId: alreadyInTriage.id,
              teamId: fx.teamId,
              previousCategory: 'triage',
              stateCategory: 'triage'
            })

            // 5) Task created outside Triage starts NO Run.
            yield* fx.taskCommands.create({
              workspaceId: fx.workspaceId,
              teamId: fx.teamId,
              title: 'Created in backlog',
              origin: { kind: 'manual' },
              actor: fx.adaActor
            })

            const startedRuns = yield* fx.db
              .select({ taskId: runs.taskId })
              .from(runs)
              .where(and(eq(runs.workspaceId, fx.workspaceId), eq(runs.loopId, dedupeLoopId)))
              .orderBy(asc(runs.createdAt), asc(runs.id))

            expect(startedRuns.map(row => row.taskId)).toEqual([createdInTriage.id, fx.candDup.id])
          })
        )
      )
  )
})
