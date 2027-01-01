import { PgClient } from '@effect/sql-pg'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, embedderSpaceKey } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  embedders,
  experimentAssignments,
  experiments,
  members,
  organizations,
  runs,
  signals,
  similarImpressions,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TaskQueries, TaskRepository, TeamCommands } from '@kitman/tasks/application'
import { TeamKey, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { EmbeddingStore, EmbeddingStoreLive } from './embedding-store'
import {
  createExperiment,
  experimentHasNeighbourExamplesArm,
  experimentHasSimilarModeArm,
  showExperiment,
  startExperiment
} from './experiment'
import { upsertRelationSuggestionIn } from './relation-suggestions'
import { makeRelationSuggestionsService, type RelationSuggestionActor } from './relation-suggestions'
import { querySignals } from './signals'
import { makeSimilarKindRegistry, makeSimilarService } from './similar'
import { makeTaskSimilarHandler } from './similar-task'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `simexp-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const cursorSecret = 'test-similar-mode-experiment-secret-0123456789'

const spaceKey = embedderSpaceKey({ model: 'simexp-embed', revision: 'v1', dimensions: 3 })

const asPerson = (userId: string): TeamReaderValue => ({ person: userId })

const asHumanActor = (userId: string) => ({ actorType: 'human' as const, actorId: userId })

const humanSuggestionActor = (userId: string): RelationSuggestionActor => ({
  actorType: 'human',
  actorId: userId,
  userId
})

const requireDefined = <Value>(value: Value | undefined, label: string): Value => {
  if (value === undefined) throw new Error(`Expected ${label} to be defined`)

  return value
}

const randomTeamKey = (lead: string) =>
  TeamKey.make(
    `${lead}${createId()
      .slice(0, 4)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, 'X')}`
  )

const findPersonIdForArm = (expectedArm: 'hybrid' | 'lexical', pickArm: (personId: string) => string): string => {
  for (let i = 0; i < 200; i++) {
    const candidate = `${prefix}-u-${expectedArm}-${i}`

    if (pickArm(candidate) === expectedArm) return candidate
  }

  throw new Error(`Could not find personId mapping to arm ${expectedArm}`)
}

contract('similar() hybrid vs lexical_only Experiment on real Postgres (KIT-895)', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const notifications = NotificationsPgLive.pipe(Layer.provide(client))
  const admission = TaskEventAdmissionLive.pipe(Layer.provide(Layer.merge(database, notifications)))
  const tasksLayer = TasksLive.pipe(Layer.provide(admission), Layer.provideMerge(client))
  const embeddingStoreLayer = EmbeddingStoreLive.pipe(Layer.provide(database))

  const runtime = ManagedRuntime.make(Layer.mergeAll(database, client, tasksLayer, embeddingStoreLayer))

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      KitmanDb | PgClient.PgClient | TaskCommands | TaskQueries | TaskRepository | TeamCommands | EmbeddingStore
    >
  ) => Effect.promise(() => runtime.runPromise(effect))

  const makeFixture = (label: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamCommands = yield* TeamCommands
      const taskCommands = yield* TaskCommands
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`
      const ownerId = `${workspaceId}-owner`
      const actor: Actor = { type: 'human', id: UserId.make(ownerId) }

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `SimExp ${label}`,
        slug: workspaceId,
        createdAt: now,
        signalsStartedAt: now
      })

      yield* db.insert(users).values({
        id: ownerId,
        name: 'Owner',
        email: `${ownerId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now
      })

      yield* db.insert(members).values({
        id: `${ownerId}-member`,
        organizationId: workspaceId,
        userId: ownerId,
        role: 'owner',
        createdAt: now
      })

      const team = yield* teamCommands.create({
        workspaceId,
        name: 'Core',
        key: randomTeamKey('SE'),
        creator: UserId.make(ownerId),
        actor
      })

      const embedderId = `${workspaceId}-emb`

      yield* db.insert(embedders).values({
        id: embedderId,
        workspaceId,
        model: 'simexp-embed',
        revision: 'v1',
        dimensions: 3,
        spaceKey,
        state: 'active',
        createdBy: ownerId,
        createdAt: now
      })

      const t1 = yield* taskCommands
        .create({
          workspaceId,
          teamId: team.id,
          title: 'Retry queue timeout handling',
          description: 'Backoff jitter for worker retries',
          origin: { kind: 'manual' },
          actor
        })
        .pipe(Effect.provideService(TeamReader, asPerson(ownerId)))

      const t2 = yield* taskCommands
        .create({
          workspaceId,
          teamId: team.id,
          title: 'Retry queue backoff jitter',
          description: 'Tune retry timeout policy',
          origin: { kind: 'manual' },
          actor
        })
        .pipe(Effect.provideService(TeamReader, asPerson(ownerId)))

      return { workspaceId, ownerId, team, embedderId, t1, t2, now }
    })

  const seedUser = (workspaceId: string, userId: string, now: Date) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb

      yield* db
        .insert(users)
        .values({
          id: userId,
          name: userId,
          email: `${userId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now
        })
        .onConflictDoNothing()

      yield* db
        .insert(members)
        .values({
          id: `${userId}-member`,
          organizationId: workspaceId,
          userId,
          role: 'member',
          createdAt: now
        })
        .onConflictDoNothing()
    })

  const startSimilarExperiment = (input: {
    readonly workspaceId: string
    readonly userId: string
    readonly unit: 'person' | 'task'
    readonly name: string
    readonly role?: string | undefined
  }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb

      const draft = yield* createExperiment(
        db,
        { workspaceId: input.workspaceId },
        {
          name: input.name,
          match: input.role === undefined ? { agent: 'similar' } : { agent: 'similar', role: input.role },
          arms: [
            { name: 'hybrid', set: { mode: 'hybrid' } },
            { name: 'lexical', set: { mode: 'lexical_only' } }
          ],
          baseline: 'hybrid',
          design: 'split',
          unit: input.unit,
          measure: { signals: ['similar.click'] },
          userId: input.userId
        }
      )

      return yield* startExperiment(db, { workspaceId: input.workspaceId }, draft.id, { userId: input.userId })
    })

  afterAll(() => runtime.dispose())

  it.effect(
    'AC1: assignment is sticky per unit (person for search/related/create_dialog, task for task_suggestions) and similar() honours the arm mode',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const taskRepository = yield* TaskRepository
          const embeddingStore = yield* EmbeddingStore
          const fx = yield* makeFixture('ac1')

          const exp = yield* startSimilarExperiment({
            workspaceId: fx.workspaceId,
            userId: fx.ownerId,
            unit: 'person',
            name: 'Hybrid vs lexical search'
          })

          let embedCalls = 0

          const similar = makeSimilarService({
            db,
            registry: makeSimilarKindRegistry([makeTaskSimilarHandler({ db, tasks: taskRepository })]),
            embeddingStore,
            queryEmbedding: {
              embed: () => {
                embedCalls += 1

                return Effect.succeed({
                  ok: true as const,
                  embedderId: fx.embedderId,
                  spaceKey,
                  dimensions: 3,
                  vector: [1, 0, 0],
                  unitId: `wu-${createId()}`
                })
              }
            },
            cursorSecret
          })

          // Probe assignment deterministically using the exact same hash function via real calls
          const { createHash } = yield* Effect.promise(() => import('node:crypto'))

          const pick = (personId: string) => {
            const hex = createHash('sha256').update(`${exp.id}:person:${personId}`).digest('hex')
            const idx = Number.parseInt(hex.slice(0, 8), 16) % 2

            return idx === 0 ? 'hybrid' : 'lexical'
          }

          const hybridUser = findPersonIdForArm('hybrid', pick)
          const lexicalUser = findPersonIdForArm('lexical', pick)

          yield* seedUser(fx.workspaceId, hybridUser, fx.now)
          yield* seedUser(fx.workspaceId, lexicalUser, fx.now)

          // lexical-assigned person across search, related, create_dialog stays sticky on lexical_only and skips embed()
          const lexSearch = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(lexicalUser),
              scope: 'workspace',
              to: { text: 'retry backoff' },
              kinds: ['task'],
              callSite: 'search'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(lexicalUser)))

          expect(lexSearch.mode).toBe('lexical_only')
          expect(lexSearch.mode === 'lexical_only' && lexSearch.lexicalReason).toBe('opted_out')
          expect(embedCalls).toBe(0)

          const lexCreate = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(lexicalUser),
              scope: 'workspace',
              to: { text: 'retry timeout' },
              kinds: ['task'],
              callSite: 'create_dialog'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(lexicalUser)))

          expect(lexCreate.mode).toBe('lexical_only')
          expect(embedCalls).toBe(0)

          const lexRelated = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(lexicalUser),
              scope: 'workspace',
              to: { kind: 'task', id: fx.t1.id },
              kinds: ['task'],
              callSite: 'related'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(lexicalUser)))

          expect(lexRelated.mode).toBe('lexical_only')

          // hybrid-assigned person runs embed() and gets hybrid mode
          const hybSearch = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(hybridUser),
              scope: 'workspace',
              to: { text: 'retry backoff' },
              kinds: ['task'],
              callSite: 'search'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(hybridUser)))

          expect(hybSearch.mode).toBe('hybrid')
          expect(embedCalls).toBe(1)

          const assignments = yield* db
            .select()
            .from(experimentAssignments)
            .where(eq(experimentAssignments.experimentId, exp.id))

          expect(assignments).toHaveLength(2)
          expect(assignments.find(row => row.unitKey === `person:${lexicalUser}`)).toMatchObject({
            unit: 'person',
            arm: 'lexical'
          })
          expect(assignments.find(row => row.unitKey === `person:${hybridUser}`)).toMatchObject({
            unit: 'person',
            arm: 'hybrid'
          })

          // All impressions carry experimentId, unitKind='person', assignedMode, and served mode
          const impressions = yield* db
            .select()
            .from(similarImpressions)
            .where(eq(similarImpressions.experimentId, exp.id))

          expect(impressions).toHaveLength(4)
          expect(impressions.filter(row => row.unitKind === 'person')).toHaveLength(4)
          expect(impressions.find(row => row.id === lexSearch.impressionId)).toMatchObject({
            arm: 'lexical',
            assignedMode: 'lexical_only',
            mode: 'lexical_only'
          })
          expect(impressions.find(row => row.id === hybSearch.impressionId)).toMatchObject({
            arm: 'hybrid',
            assignedMode: 'hybrid',
            mode: 'hybrid'
          })

          // task_suggestions is NOT enrolled in a running 'person' Experiment
          const unEnrolledTaskSuggestions = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(lexicalUser),
              scope: 'workspace',
              to: { kind: 'task', id: fx.t1.id },
              kinds: ['task'],
              callSite: 'task_suggestions',
              unit: { kind: 'task', id: fx.t1.id }
            })
            .pipe(Effect.provideService(TeamReader, asPerson(lexicalUser)))

          const [taskSugImp] = yield* db
            .select()
            .from(similarImpressions)
            .where(eq(similarImpressions.id, requireDefined(unEnrolledTaskSuggestions.impressionId, 'taskSugImp')))

          expect(taskSugImp?.experimentId).toBeNull()
          expect(taskSugImp?.assignedMode).toBeNull()

          const assignmentsAfterTaskSug = yield* db
            .select()
            .from(experimentAssignments)
            .where(eq(experimentAssignments.experimentId, exp.id))

          expect(assignmentsAfterTaskSug).toHaveLength(2)
        })
      )
  )

  it.effect(
    'AC2: no-click and click attach as Signals to the assigned arm; hybrid-assigned lexical_only counts for hybrid with served mode recorded',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const taskRepository = yield* TaskRepository
          const embeddingStore = yield* EmbeddingStore
          const fx = yield* makeFixture('ac2')

          const exp = yield* startSimilarExperiment({
            workspaceId: fx.workspaceId,
            userId: fx.ownerId,
            unit: 'person',
            name: 'Hybrid ITT test'
          })

          // Simulate Runner unavailable so a hybrid-assigned impression is served lexical_only (no_runner)
          const similar = makeSimilarService({
            db,
            registry: makeSimilarKindRegistry([makeTaskSimilarHandler({ db, tasks: taskRepository })]),
            embeddingStore,
            queryEmbedding: {
              embed: () => Effect.succeed({ ok: false as const, reason: 'no_runner' as const })
            },
            cursorSecret
          })

          const { createHash } = yield* Effect.promise(() => import('node:crypto'))

          const pick = (personId: string) => {
            const hex = createHash('sha256').update(`${exp.id}:person:${personId}`).digest('hex')
            const idx = Number.parseInt(hex.slice(0, 8), 16) % 2

            return idx === 0 ? 'hybrid' : 'lexical'
          }

          const hybridUser = findPersonIdForArm('hybrid', pick)
          const lexicalUser = findPersonIdForArm('lexical', pick)

          yield* seedUser(fx.workspaceId, hybridUser, fx.now)
          yield* seedUser(fx.workspaceId, lexicalUser, fx.now)

          // Impression 1 (hybrid-assigned, served lexical_only due to no_runner): NO CLICK
          const noClickImp = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(hybridUser),
              scope: 'workspace',
              to: { text: 'retry queue' },
              kinds: ['task'],
              callSite: 'search'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(hybridUser)))

          expect(noClickImp.mode).toBe('lexical_only')
          expect(noClickImp.mode === 'lexical_only' && noClickImp.lexicalReason).toBe('no_runner')

          // Impression 2 (hybrid-assigned, served lexical_only due to no_runner): CLICK
          const clickImp = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(hybridUser),
              scope: 'workspace',
              to: { text: 'retry timeout' },
              kinds: ['task'],
              callSite: 'search'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(hybridUser)))

          expect(clickImp.impressionId).toBeDefined()
          expect(clickImp.items.length).toBeGreaterThan(0)

          const clickImpressionId = requireDefined(clickImp.impressionId, 'clickImp.impressionId')
          const firstClickItem = requireDefined(clickImp.items[0], 'clickImp.items[0]')
          const noClickImpressionId = requireDefined(noClickImp.impressionId, 'noClickImp.impressionId')

          const clickResult1 = yield* similar.recordClick({
            workspaceId: fx.workspaceId,
            actor: asHumanActor(hybridUser),
            impressionId: clickImpressionId,
            ref: { kind: firstClickItem.kind, id: firstClickItem.id },
            rank: 1
          })

          expect(clickResult1.recorded).toBe(true)

          // Repeated click on the same (impressionId, ref) is idempotent and creates no duplicate Signal rows
          const clickResult2 = yield* similar.recordClick({
            workspaceId: fx.workspaceId,
            actor: asHumanActor(hybridUser),
            impressionId: clickImpressionId,
            ref: { kind: firstClickItem.kind, id: firstClickItem.id },
            rank: 1
          })

          expect(clickResult2.recorded).toBe(false)

          const clickSignalRows = yield* db
            .select()
            .from(signals)
            .where(
              and(
                eq(signals.workspaceId, fx.workspaceId),
                eq(signals.subjectKind, 'impression'),
                eq(signals.subjectId, clickImpressionId),
                eq(signals.name, 'similar.click')
              )
            )

          expect(clickSignalRows).toHaveLength(2) // initial false + single superseding true

          // Impression 3 (lexical-assigned, served lexical_only opted_out): NO CLICK
          const lexImp = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(lexicalUser),
              scope: 'workspace',
              to: { text: 'retry backoff' },
              kinds: ['task'],
              callSite: 'search'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(lexicalUser)))

          expect(lexImp.mode).toBe('lexical_only')

          // Verify raw active signals (1 no-click false, 1 click true on hybrid; 1 no-click false on lexical)
          const activeByArmMode = yield* querySignals(db, {
            workspaceId: fx.workspaceId,
            since: toDate(fx.now.getTime() - 60_000).toISOString(),
            signals: ['similar.click'],
            by: ['arm', 'mode'],
            reader: asPerson(fx.ownerId)
          })

          expect(activeByArmMode.groups).toEqual([
            {
              key: { arm: 'hybrid', mode: 'lexical_only' },
              signal: 'similar.click',
              count: 2,
              sum: 1,
              mean: 0.5,
              median: 0,
              p90: 1,
              unknown: 0,
              counts: { false: 1, true: 1 }
            },
            {
              key: { arm: 'lexical', mode: 'lexical_only' },
              signal: 'similar.click',
              count: 1,
              sum: 0,
              mean: 0,
              median: 0,
              p90: 0,
              unknown: 0,
              counts: { false: 1 }
            }
          ])

          // Verify no-click signal attribution records both assignedMode=hybrid and servedMode=lexical_only
          const [noClickRow] = yield* db
            .select()
            .from(signals)
            .where(
              and(
                eq(signals.workspaceId, fx.workspaceId),
                eq(signals.subjectKind, 'impression'),
                eq(signals.subjectId, noClickImpressionId),
                eq(signals.name, 'similar.click')
              )
            )

          expect(noClickRow?.valueBoolean).toBe(false)
          expect(noClickRow?.attributionJson).toMatchObject({
            kind: 'similar',
            experimentId: exp.id,
            arm: 'hybrid',
            assignedMode: 'hybrid',
            servedMode: 'lexical_only',
            lexicalReason: 'no_runner'
          })

          // Verify showExperiment reports servedModes breakdown beside the experiment
          const shown = yield* showExperiment(db, { workspaceId: fx.workspaceId }, exp.id)

          expect(shown.servedModes).toEqual([
            {
              arm: 'hybrid',
              assignedMode: 'hybrid',
              servedMode: 'lexical_only',
              lexicalReason: 'no_runner',
              count: 2
            },
            {
              arm: 'lexical',
              assignedMode: 'lexical_only',
              servedMode: 'lexical_only',
              lexicalReason: 'opted_out',
              count: 1
            }
          ])
        })
      )
  )

  it.effect('AC3: a dedupe judge verdict produces no Signal; a person accept or dismiss does', () =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const pg = yield* PgClient.PgClient
        const taskRepository = yield* TaskRepository
        const taskQueries = yield* TaskQueries
        const taskCommands = yield* TaskCommands
        const embeddingStore = yield* EmbeddingStore
        const fx = yield* makeFixture('ac3')

        const exp = yield* startSimilarExperiment({
          workspaceId: fx.workspaceId,
          userId: fx.ownerId,
          unit: 'task',
          name: 'Task suggestions mode test'
        })

        const similar = makeSimilarService({
          db,
          registry: makeSimilarKindRegistry([makeTaskSimilarHandler({ db, tasks: taskRepository })]),
          embeddingStore,
          queryEmbedding: {
            embed: () => Effect.succeed({ ok: false as const, reason: 'no_runner' as const })
          },
          cursorSecret
        })

        const suggestions = makeRelationSuggestionsService({
          db,
          sql: pg,
          similar,
          taskRepository,
          taskQueries,
          taskCommands
        })

        // Create a real Run row for the dedupe judge verdict FK
        const judgeRunId = `${fx.workspaceId}-judge-run`

        yield* db.insert(runs).values({
          id: judgeRunId,
          workspaceId: fx.workspaceId,
          teamId: fx.team.id,
          taskId: fx.t1.id,
          loopId: 'dedupe',
          role: null,
          resourceVersion: 1,
          status: 'completed',
          claimable: false,
          resumeRequested: false,
          attempt: 1,
          triggerJson: {
            event: 'manual.requested',
            eventId: `evt-${judgeRunId}`,
            occurredAt: fx.now.toISOString(),
            metadata: {}
          },
          stateJson: { stepStates: [], resultMetadata: {} },
          inputJson: {},
          createdAt: fx.now,
          completedAt: fx.now,
          updatedAt: fx.now
        })

        // Dedupe judge Run upserts a verdict -> MUST emit zero Signals
        yield* upsertRelationSuggestionIn(db, {
          workspaceId: fx.workspaceId,
          taskId: fx.t1.id,
          candidateTaskId: fx.t2.id,
          source: 'run',
          runId: judgeRunId,
          step: 'judge',
          verdict: 'duplicate_of',
          reason: 'Same retry timeout handling'
        })

        const signalsAfterJudge = yield* db.select().from(signals).where(eq(signals.workspaceId, fx.workspaceId))

        expect(signalsAfterJudge).toHaveLength(0)

        // Listing task suggestions assigns sticky arm keyed by task:<t1.id> and returns impressionId
        const list = yield* suggestions
          .list({
            workspaceId: fx.workspaceId,
            taskRef: fx.t1.id,
            actor: humanSuggestionActor(fx.ownerId)
          })
          .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

        expect(list.impressionId).toBeDefined()

        const [taskAssignment] = yield* db
          .select()
          .from(experimentAssignments)
          .where(
            and(eq(experimentAssignments.experimentId, exp.id), eq(experimentAssignments.unitKey, `task:${fx.t1.id}`))
          )

        expect(taskAssignment?.unit).toBe('task')

        // Person accepts the suggestion with impressionId -> MUST emit similar.suggestion_decision = 'accepted'
        yield* suggestions
          .accept({
            workspaceId: fx.workspaceId,
            taskRef: fx.t1.id,
            candidateRef: fx.t2.id,
            kind: 'duplicate',
            actor: humanSuggestionActor(fx.ownerId),
            impressionId: list.impressionId
          })
          .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

        const decisionRows = yield* db
          .select()
          .from(signals)
          .where(
            and(
              eq(signals.workspaceId, fx.workspaceId),
              eq(signals.subjectKind, 'task'),
              eq(signals.subjectId, fx.t1.id),
              eq(signals.name, 'similar.suggestion_decision')
            )
          )

        expect(decisionRows).toHaveLength(1)
        expect(decisionRows[0]?.valueKind).toBe('enum')
        expect(decisionRows[0]?.valueEnum).toBe('accepted')
        expect(decisionRows[0]?.attributionJson).toMatchObject({
          kind: 'similar',
          callSite: 'task_suggestions',
          impressionId: list.impressionId,
          experimentId: exp.id,
          arm: taskAssignment?.arm,
          servedMode: list.mode
        })

        // Grouping similar.suggestion_decision by arm works via querySignals
        const assignedTaskArm = requireDefined(taskAssignment, 'taskAssignment').arm

        const decisionQuery = yield* querySignals(db, {
          workspaceId: fx.workspaceId,
          since: toDate(fx.now.getTime() - 60_000).toISOString(),
          signals: ['similar.suggestion_decision'],
          by: ['arm', 'mode'],
          reader: asPerson(fx.ownerId)
        })

        expect(decisionQuery.groups).toEqual([
          {
            key: { arm: assignedTaskArm, mode: list.mode },
            signal: 'similar.suggestion_decision',
            count: 1,
            unknown: 0,
            counts: { accepted: 1 }
          }
        ])

        // Person dismisses another suggestion -> emits similar.suggestion_decision = 'dismissed'
        const t3 = yield* taskCommands
          .create({
            workspaceId: fx.workspaceId,
            teamId: fx.team.id,
            title: 'Retry queue metrics',
            description: 'Add counters for retries',
            origin: { kind: 'manual' },
            actor: { type: 'human', id: UserId.make(fx.ownerId) }
          })
          .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

        yield* suggestions
          .dismiss({
            workspaceId: fx.workspaceId,
            taskRef: fx.t1.id,
            candidateRef: t3.id,
            actor: humanSuggestionActor(fx.ownerId),
            impressionId: list.impressionId
          })
          .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

        const dismissedRows = yield* db
          .select()
          .from(signals)
          .where(
            and(
              eq(signals.workspaceId, fx.workspaceId),
              eq(signals.subjectKind, 'task'),
              eq(signals.subjectId, fx.t1.id),
              eq(signals.name, 'similar.suggestion_decision'),
              eq(signals.key, t3.id)
            )
          )

        expect(dismissedRows).toHaveLength(1)
        expect(dismissedRows[0]?.valueEnum).toBe('dismissed')
        expect(dismissedRows[0]?.attributionJson).toMatchObject({
          kind: 'similar',
          experimentId: exp.id,
          arm: taskAssignment?.arm,
          servedMode: list.mode
        })
      })
    )
  )

  it.effect(
    'rejects mixed arm arrays, step/run units on similar Experiments, and enforces composite FK isolation & ON DELETE SET NULL (experiment_id)',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fxA = yield* makeFixture('fk-a')
          const fxB = yield* makeFixture('fk-b')

          // Helper guards use .every(...)
          expect(
            experimentHasSimilarModeArm([
              { name: 'a', set: { mode: 'hybrid' } },
              { name: 'b', set: { neighbourExamples: 'off' } }
            ])
          ).toBe(false)
          expect(
            experimentHasNeighbourExamplesArm([
              { name: 'a', set: { mode: 'hybrid' } },
              { name: 'b', set: { neighbourExamples: 'off' } }
            ])
          ).toBe(false)

          // createExperiment rejects mixed arm arrays
          const mixedErr = yield* Effect.flip(
            createExperiment(
              db,
              { workspaceId: fxA.workspaceId },
              {
                name: 'Mixed similar and rule',
                match: { agent: 'similar' },
                arms: [
                  { name: 'a', set: { mode: 'hybrid' } },
                  { name: 'b', set: { effort: 'high' } }
                ],
                baseline: 'a',
                design: 'split',
                unit: 'person',
                measure: { signals: ['similar.click'] },
                userId: fxA.ownerId
              }
            )
          )

          expect(mixedErr.message).toMatch(/same patch kind/)

          // createExperiment rejects unit: 'step' | 'run' for similar mode Experiments
          for (const badUnit of ['step', 'run'] as const) {
            const unitErr = yield* Effect.flip(
              createExperiment(
                db,
                { workspaceId: fxA.workspaceId },
                {
                  name: `Bad unit ${badUnit}`,
                  match: { agent: 'similar' },
                  arms: [
                    { name: 'hybrid', set: { mode: 'hybrid' } },
                    { name: 'lexical', set: { mode: 'lexical_only' } }
                  ],
                  baseline: 'hybrid',
                  design: 'split',
                  unit: badUnit,
                  measure: { signals: ['similar.click'] },
                  userId: fxA.ownerId
                }
              )
            )

            expect(unitErr.message).toMatch(/person.*task/)
          }

          // Cross-workspace experiment_id is rejected by composite FK
          const expB = yield* startSimilarExperiment({
            workspaceId: fxB.workspaceId,
            userId: fxB.ownerId,
            unit: 'person',
            name: 'Workspace B exp'
          })

          const crossWsErr = yield* Effect.flip(
            db.insert(similarImpressions).values({
              id: `${prefix}-imp-cross-ws`,
              workspaceId: fxA.workspaceId,
              actorType: 'human',
              actorId: fxA.ownerId,
              callSite: 'search',
              unitKind: 'person',
              unitId: fxA.ownerId,
              experimentId: expB.id,
              arm: 'hybrid',
              assignedMode: 'hybrid',
              mode: 'hybrid',
              lexicalReason: null,
              returnedRefsJson: [],
              createdAt: fxA.now
            })
          )

          expect(crossWsErr).toMatchObject({
            cause: {
              reasons: [
                {
                  error: {
                    cause: {
                      cause: {
                        code: '23503',
                        constraint: 'similar_impressions_experiment_workspace_fkey'
                      }
                    }
                  }
                }
              ]
            }
          })

          // Deleting an Experiment sets experiment_id = NULL while preserving workspace_id
          const sameWsImpId = `${prefix}-imp-delete-exp`

          yield* db.insert(similarImpressions).values({
            id: sameWsImpId,
            workspaceId: fxB.workspaceId,
            actorType: 'human',
            actorId: fxB.ownerId,
            callSite: 'search',
            unitKind: 'person',
            unitId: fxB.ownerId,
            experimentId: expB.id,
            arm: 'hybrid',
            assignedMode: 'hybrid',
            mode: 'hybrid',
            lexicalReason: null,
            returnedRefsJson: [],
            createdAt: fxB.now
          })

          yield* db.delete(experiments).where(eq(experiments.id, expB.id))

          const [afterDelete] = yield* db
            .select()
            .from(similarImpressions)
            .where(eq(similarImpressions.id, sameWsImpId))

          expect(afterDelete?.experimentId).toBeNull()
          expect(afterDelete?.workspaceId).toBe(fxB.workspaceId)
        })
      )
  )

  it.effect(
    'isolates private-team similar.click & similar.suggestion_decision Signals, keeps teamId consistent, rejects cross-call-site/cross-task impressionId, and emits 0 Signals without an Experiment',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const pg = yield* PgClient.PgClient
          const teamCommands = yield* TeamCommands
          const taskCommands = yield* TaskCommands
          const taskQueries = yield* TaskQueries
          const taskRepository = yield* TaskRepository
          const embeddingStore = yield* EmbeddingStore
          const fx = yield* makeFixture('priv')

          const outsiderId = `${fx.workspaceId}-outsider`

          yield* seedUser(fx.workspaceId, outsiderId, fx.now)

          const privateTeam = yield* teamCommands.create({
            workspaceId: fx.workspaceId,
            name: 'Secret',
            key: randomTeamKey('PR'),
            creator: UserId.make(fx.ownerId),
            actor: { type: 'human', id: UserId.make(fx.ownerId) }
          })

          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam.id))

          const privT1 = yield* taskCommands
            .create({
              workspaceId: fx.workspaceId,
              teamId: privateTeam.id,
              title: 'Private billing migration plan',
              description: 'Move private billing tables',
              origin: { kind: 'manual' },
              actor: { type: 'human', id: UserId.make(fx.ownerId) }
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          const privT2 = yield* taskCommands
            .create({
              workspaceId: fx.workspaceId,
              teamId: privateTeam.id,
              title: 'Private billing migration rollout',
              description: 'Roll out private billing tables',
              origin: { kind: 'manual' },
              actor: { type: 'human', id: UserId.make(fx.ownerId) }
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          const similar = makeSimilarService({
            db,
            registry: makeSimilarKindRegistry([makeTaskSimilarHandler({ db, tasks: taskRepository })]),
            embeddingStore,
            queryEmbedding: {
              embed: () => Effect.succeed({ ok: false as const, reason: 'no_runner' as const })
            },
            cursorSecret
          })

          // Non-experiment impression emits 0 Signals on find and recordClick
          const noExpSearch = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { text: 'retry queue' },
              kinds: ['task'],
              callSite: 'search'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          const noExpImpId = requireDefined(noExpSearch.impressionId, 'noExpSearch.impressionId')
          const noExpItem = requireDefined(noExpSearch.items[0], 'noExpSearch.items[0]')

          yield* similar.recordClick({
            workspaceId: fx.workspaceId,
            actor: asHumanActor(fx.ownerId),
            impressionId: noExpImpId,
            ref: { kind: noExpItem.kind, id: noExpItem.id },
            rank: 1
          })

          const signalsWithoutExp = yield* db.select().from(signals).where(eq(signals.workspaceId, fx.workspaceId))

          expect(signalsWithoutExp).toHaveLength(0)

          // Start Workspace-level Experiments (teamId = null) for both task and person units
          const taskExp = yield* startSimilarExperiment({
            workspaceId: fx.workspaceId,
            userId: fx.ownerId,
            unit: 'task',
            name: 'WS task exp',
            role: 'task_suggestions'
          })

          const suggestions = makeRelationSuggestionsService({
            db,
            sql: pg,
            similar,
            taskRepository,
            taskQueries,
            taskCommands
          })

          // task_suggestions on private-team Task emits similar.click with teamId = privateTeam.id
          const privList = yield* suggestions
            .list({
              workspaceId: fx.workspaceId,
              taskRef: privT1.id,
              actor: humanSuggestionActor(fx.ownerId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          const privImpId = requireDefined(privList.impressionId, 'privList.impressionId')

          // Accept on private-team Task emits similar.suggestion_decision with teamId = privateTeam.id
          yield* suggestions
            .accept({
              workspaceId: fx.workspaceId,
              taskRef: privT1.id,
              candidateRef: privT2.id,
              kind: 'related',
              actor: humanSuggestionActor(fx.ownerId),
              impressionId: privImpId
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          // Cross-call-site impressionId (from search) is rejected by accept/dismiss
          const crossSiteErr = yield* Effect.flip(
            suggestions
              .dismiss({
                workspaceId: fx.workspaceId,
                taskRef: privT1.id,
                candidateRef: fx.t1.id,
                actor: humanSuggestionActor(fx.ownerId),
                impressionId: noExpImpId
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))
          )

          expect(crossSiteErr.message).toMatch(/task_suggestions/)

          // Cross-task impressionId (privT1's impression used for fx.t1) is rejected by accept/dismiss
          const crossTaskErr = yield* Effect.flip(
            suggestions
              .dismiss({
                workspaceId: fx.workspaceId,
                taskRef: fx.t1.id,
                candidateRef: fx.t2.id,
                actor: humanSuggestionActor(fx.ownerId),
                impressionId: privImpId
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))
          )

          expect(crossTaskErr.message).toMatch(/task_suggestions/)

          // Click on the private-team task_suggestions impression preserves teamId = privateTeam.id
          yield* similar.recordClick({
            workspaceId: fx.workspaceId,
            actor: asHumanActor(fx.ownerId),
            impressionId: privImpId,
            ref: { kind: 'task', id: privT2.id },
            rank: 1
          })

          // Check stored teamId on both Signals
          const storedPrivSignals = yield* db
            .select()
            .from(signals)
            .where(and(eq(signals.workspaceId, fx.workspaceId), eq(signals.teamId, privateTeam.id)))

          expect(storedPrivSignals.some(row => row.name === 'similar.click' && row.valueBoolean === true)).toBe(true)
          expect(
            storedPrivSignals.some(row => row.name === 'similar.suggestion_decision' && row.valueEnum === 'accepted')
          ).toBe(true)

          // Outsider (not in privateTeam) MUST see zero aggregate counts for both Signals
          const outsiderQuery = yield* querySignals(db, {
            workspaceId: fx.workspaceId,
            since: toDate(fx.now.getTime() - 60_000).toISOString(),
            signals: ['similar.click', 'similar.suggestion_decision'],
            by: ['arm', 'mode'],
            reader: asPerson(outsiderId)
          })

          expect(outsiderQuery.groups).toEqual([])

          // Even if a similar.click signal row had team_id = NULL, readableImpressionSet still blocks outsiders
          yield* db
            .update(signals)
            .set({ teamId: null })
            .where(and(eq(signals.workspaceId, fx.workspaceId), eq(signals.subjectId, privImpId)))

          const outsiderNullTeamQuery = yield* querySignals(db, {
            workspaceId: fx.workspaceId,
            since: toDate(fx.now.getTime() - 60_000).toISOString(),
            signals: ['similar.click'],
            by: ['arm', 'mode'],
            reader: asPerson(outsiderId)
          })

          expect(outsiderNullTeamQuery.groups).toEqual([])

          yield* db
            .update(signals)
            .set({ teamId: privateTeam.id })
            .where(and(eq(signals.workspaceId, fx.workspaceId), eq(signals.subjectId, privImpId)))

          // Private-team member filtering by teamId sees consistent counts for BOTH Signals
          const teamMemberQuery = yield* querySignals(db, {
            workspaceId: fx.workspaceId,
            teamId: privateTeam.id,
            since: toDate(fx.now.getTime() - 60_000).toISOString(),
            signals: ['similar.click', 'similar.suggestion_decision'],
            by: ['arm', 'mode'],
            reader: asPerson(fx.ownerId)
          })

          expect(teamMemberQuery.groups.map(group => group.signal).sort()).toEqual([
            'similar.click',
            'similar.suggestion_decision'
          ])

          // Verify related on a private-team Task with a person Experiment also keeps teamId = privateTeam.id
          const personExp = yield* startSimilarExperiment({
            workspaceId: fx.workspaceId,
            userId: fx.ownerId,
            unit: 'person',
            name: 'WS person exp',
            role: 'related'
          })

          const relatedRes = yield* similar
            .find({
              workspaceId: fx.workspaceId,
              actor: asHumanActor(fx.ownerId),
              scope: 'workspace',
              to: { kind: 'task', id: privT1.id },
              kinds: ['task'],
              callSite: 'related'
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          const relatedImpId = requireDefined(relatedRes.impressionId, 'relatedRes.impressionId')

          yield* similar.recordClick({
            workspaceId: fx.workspaceId,
            actor: asHumanActor(fx.ownerId),
            impressionId: relatedImpId,
            ref: { kind: 'task', id: privT2.id },
            rank: 1
          })

          const relatedClickSignals = yield* db
            .select()
            .from(signals)
            .where(
              and(
                eq(signals.workspaceId, fx.workspaceId),
                eq(signals.subjectKind, 'impression'),
                eq(signals.subjectId, relatedImpId),
                eq(signals.name, 'similar.click')
              )
            )

          expect(relatedClickSignals).toHaveLength(2)
          expect(relatedClickSignals.every(row => row.teamId === privateTeam.id)).toBe(true)

          // Outsider still sees 0 Signals even for the person-unit `related` impression on privateTeam's Task
          const outsiderAfterRelated = yield* querySignals(db, {
            workspaceId: fx.workspaceId,
            since: toDate(fx.now.getTime() - 60_000).toISOString(),
            signals: ['similar.click', 'similar.suggestion_decision'],
            by: ['arm', 'mode'],
            reader: asPerson(outsiderId)
          })

          expect(outsiderAfterRelated.groups).toEqual([])
          expect(taskExp.id).not.toBe(personExp.id)
        })
      )
  )
})
