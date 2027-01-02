import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  members,
  organizations,
  relationSuggestions,
  similarImpressions,
  taskRelations,
  tasks,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TaskQueries, TaskRepository, TeamCommands } from '@kitman/tasks/application'
import { TeamKey, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { PgClient } from '@effect/sql-pg'
import { and, eq } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Result from 'effect/Result'
import { KitmanDb, KitmanDbLive } from './db'
import { EmbeddingStore, EmbeddingStoreLive } from './embedding-store'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { makeRelationSuggestionsService, type RelationSuggestionActor } from './relation-suggestions'
import { makeSimilarKindRegistry, makeSimilarService } from './similar'
import { makeTaskSimilarHandler } from './similar-task'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const prefix = `rs-${process.pid}-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`

const cursorSecret = 'test-relation-suggestions-cursor-secret-0123456789'

const randomTeamKey = (lead: string) =>
  TeamKey.make(
    `${lead}${createId()
      .slice(0, 4)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, 'X')}`
  )

const asPerson = (userId: string): TeamReaderValue => ({ person: userId })

const humanActor = (userId: string): RelationSuggestionActor => ({
  actorType: 'human',
  actorId: userId,
  userId
})

const delegatedActor = (agentId: string, userId: string, inStep?: boolean): RelationSuggestionActor => ({
  actorType: 'delegated_agent',
  actorId: agentId,
  delegatedByUserId: userId,
  ...(inStep === undefined ? undefined : { inStep })
})

const autonomousAgentActor = (agentId: string): RelationSuggestionActor => ({
  actorType: 'agent',
  actorId: agentId,
  inStep: true
})

contract('RelationSuggestionsService on real Postgres (KIT-885)', () => {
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

  const makeService = () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const pg = yield* PgClient.PgClient
      const taskRepository = yield* TaskRepository
      const taskQueries = yield* TaskQueries
      const taskCommands = yield* TaskCommands
      const embeddingStore = yield* EmbeddingStore

      const similar = makeSimilarService({
        db,
        registry: makeSimilarKindRegistry([makeTaskSimilarHandler({ db, tasks: taskRepository })]),
        embeddingStore,
        queryEmbedding: {
          embed: () => Effect.succeed({ ok: false as const, reason: 'no_embedder' as const })
        },
        cursorSecret
      })

      return makeRelationSuggestionsService({
        db,
        sql: pg,
        similar,
        taskRepository,
        taskQueries,
        taskCommands
      })
    })

  const makeFixture = (label: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const teamCommands = yield* TeamCommands
      const taskCommands = yield* TaskCommands
      const now = toDate(wallClockMillis())
      const workspaceId = `${prefix}-ws-${label}-${createId().slice(0, 5)}`
      const ownerId = `${workspaceId}-owner`
      const viewerId = `${workspaceId}-viewer`
      const ownerActor: Actor = { type: 'human', id: UserId.make(ownerId) }

      yield* db.insert(organizations).values({
        id: workspaceId,
        name: `WS ${label}`,
        slug: workspaceId,
        createdAt: now
      })

      yield* db.insert(users).values([
        {
          id: ownerId,
          name: 'Owner',
          email: `${ownerId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now
        },
        {
          id: viewerId,
          name: 'Viewer',
          email: `${viewerId}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now
        }
      ])

      yield* db.insert(members).values([
        { id: createId(), organizationId: workspaceId, userId: ownerId, role: 'owner', createdAt: now },
        { id: createId(), organizationId: workspaceId, userId: viewerId, role: 'member', createdAt: now }
      ])

      const publicTeam = yield* teamCommands.create({
        workspaceId,
        name: 'Public Team',
        key: randomTeamKey('PUB'),
        creator: UserId.make(ownerId),
        actor: ownerActor
      })

      yield* teamCommands.addMember({
        workspaceId,
        teamId: publicTeam.id,
        userId: UserId.make(viewerId),
        actor: ownerActor
      })

      const privateTeam = yield* teamCommands.create({
        workspaceId,
        name: 'Secret Team',
        key: randomTeamKey('SEC'),
        creator: UserId.make(ownerId),
        actor: ownerActor
      })

      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeam.id))

      const createTask = (title: string, description: string, teamId = publicTeam.id) =>
        taskCommands
          .create({
            workspaceId,
            teamId,
            title,
            description,
            origin: { kind: 'manual' },
            actor: ownerActor
          })
          .pipe(Effect.provideService(TeamReader, asPerson(ownerId)))

      return { workspaceId, ownerId, viewerId, ownerActor, publicTeam, privateTeam, createTask }
    })

  afterAll(() => runtime.dispose())

  it.effect(
    'accepting duplicate_of adds a duplicate relation through addRelation and leaves both Task states unchanged',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('accept-dup')
          const service = yield* makeService()
          const db = yield* KitmanDb

          const source = yield* fx.createTask('Fix webhook retry storm', 'Webhooks retry infinitely on 502 responses')

          const candidate = yield* fx.createTask(
            'Webhook retry loop on 502',
            'Retries never back off when gateway returns 502'
          )

          yield* service.upsert({
            workspaceId: fx.workspaceId,
            taskId: source.id,
            candidateTaskId: candidate.id,
            source: 'run',
            runId: null,
            step: 'judge',
            verdict: 'duplicate_of',
            reason: 'Both describe unbounded webhook retries on 502 errors.'
          })

          const listed = yield* service
            .list({
              workspaceId: fx.workspaceId,
              taskRef: source.key,
              actor: humanActor(fx.viewerId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

          expect(listed.items.some(item => item.candidateTaskId === candidate.id)).toBe(true)

          const found = listed.items.find(item => item.candidateTaskId === candidate.id)

          expect(found?.verdict).toBe('duplicate_of')
          expect(found?.reason).toBe('Both describe unbounded webhook retries on 502 errors.')

          const accepted = yield* service
            .accept({
              workspaceId: fx.workspaceId,
              taskRef: source.id,
              candidateRef: candidate.id,
              kind: 'duplicate',
              actor: delegatedActor('agent-cli-1', fx.viewerId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

          expect(accepted.relation.kind).toBe('duplicate')
          expect(accepted.relation.taskId).toBe(source.id)
          expect(accepted.relation.relatedTaskId).toBe(candidate.id)
          expect(accepted.suggestion.state).toBe('accepted')
          expect(accepted.suggestion.decidedBy).toBe(fx.viewerId)
          expect(accepted.suggestion.decidedAt).not.toBeNull()

          // Verify relation exists in task_relations.
          const [relRow] = yield* db
            .select()
            .from(taskRelations)
            .where(
              and(
                eq(taskRelations.taskId, source.id),
                eq(taskRelations.relatedTaskId, candidate.id),
                eq(taskRelations.kind, 'duplicate')
              )
            )

          expect(relRow).toBeDefined()

          // Verify NEITHER Task's state changed!
          const [sourceAfter] = yield* db.select().from(tasks).where(eq(tasks.id, source.id))
          const [candidateAfter] = yield* db.select().from(tasks).where(eq(tasks.id, candidate.id))

          expect(sourceAfter?.stateId).toBe(source.stateId)
          expect(sourceAfter?.stateCategory).toBe(source.stateCategory)
          expect(candidateAfter?.stateId).toBe(candidate.stateId)
          expect(candidateAfter?.stateCategory).toBe(candidate.stateCategory)

          // Verify accepted row is excluded from list and judge rerun leaves it accepted.
          const listedAfter = yield* service
            .list({
              workspaceId: fx.workspaceId,
              taskRef: source.id,
              actor: humanActor(fx.viewerId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

          expect(listedAfter.items.some(item => item.candidateTaskId === candidate.id)).toBe(false)

          const rerun = yield* service.upsert({
            workspaceId: fx.workspaceId,
            taskId: source.id,
            candidateTaskId: candidate.id,
            source: 'run',
            step: 'judge-v2',
            verdict: 'related',
            reason: 'New verdict should not overwrite accepted row'
          })

          expect(rerun.state).toBe('accepted')
          expect(rerun.verdict).toBe('duplicate_of')
          expect(rerun.reason).toBe('Both describe unbounded webhook retries on 502 errors.')
          expect(rerun.step).toBe('judge')
        })
      )
  )

  it.effect(
    'dismissed candidate is not shown again and judge rerun leaves it dismissed; open row updates on rerun',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('dismiss-rerun')
          const service = yield* makeService()
          const db = yield* KitmanDb

          const source = yield* fx.createTask(
            'Improve search ranking',
            'Rank exact title matches higher in global search'
          )

          const dismissed = yield* fx.createTask('Search ranking tweaks', 'Boost exact matches in search ranking')
          const openCand = yield* fx.createTask('Title boost in search', 'Weight title matches above body matches')

          yield* service.upsert({
            workspaceId: fx.workspaceId,
            taskId: source.id,
            candidateTaskId: dismissed.id,
            source: 'run',
            step: 'judge-1',
            verdict: 'related',
            reason: 'Initial reason'
          })

          yield* service.upsert({
            workspaceId: fx.workspaceId,
            taskId: source.id,
            candidateTaskId: openCand.id,
            source: 'run',
            step: 'judge-1',
            verdict: 'related',
            reason: 'First judge pass'
          })

          // Rerun updates open row.
          const updatedOpen = yield* service.upsert({
            workspaceId: fx.workspaceId,
            taskId: source.id,
            candidateTaskId: openCand.id,
            source: 'run',
            step: 'judge-2',
            verdict: 'duplicate_of',
            reason: 'Second judge pass upgraded verdict'
          })

          expect(updatedOpen.state).toBe('open')
          expect(updatedOpen.verdict).toBe('duplicate_of')
          expect(updatedOpen.reason).toBe('Second judge pass upgraded verdict')
          expect(updatedOpen.step).toBe('judge-2')

          // Dismiss the first candidate.
          const dismissedRow = yield* service
            .dismiss({
              workspaceId: fx.workspaceId,
              taskRef: source.id,
              candidateRef: dismissed.id,
              actor: humanActor(fx.viewerId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

          expect(dismissedRow.state).toBe('dismissed')
          expect(dismissedRow.decidedBy).toBe(fx.viewerId)
          expect(dismissedRow.decidedAt).not.toBeNull()

          // Judge rerun on dismissed row leaves it dismissed and unchanged.
          const rerunDismissed = yield* service.upsert({
            workspaceId: fx.workspaceId,
            taskId: source.id,
            candidateTaskId: dismissed.id,
            source: 'run',
            step: 'judge-3',
            verdict: 'duplicate_of',
            reason: 'Attempted reopen'
          })

          expect(rerunDismissed.state).toBe('dismissed')
          expect(rerunDismissed.verdict).toBe('related')
          expect(rerunDismissed.reason).toBe('Initial reason')
          expect(rerunDismissed.step).toBe('judge-1')

          // Listing excludes dismissed candidate and still includes open candidate.
          const listed = yield* service
            .list({
              workspaceId: fx.workspaceId,
              taskRef: source.id,
              actor: humanActor(fx.viewerId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

          expect(listed.items.some(item => item.candidateTaskId === dismissed.id)).toBe(false)
          expect(listed.items.find(item => item.candidateTaskId === openCand.id)?.verdict).toBe('duplicate_of')

          // Double-check DB uniqueness and row state.
          const rows = yield* db
            .select()
            .from(relationSuggestions)
            .where(
              and(eq(relationSuggestions.taskId, source.id), eq(relationSuggestions.candidateTaskId, dismissed.id))
            )

          expect(rows).toHaveLength(1)
          expect(rows[0]?.state).toBe('dismissed')
        })
      )
  )

  it.effect(
    'moving candidate to a Private Team the viewer is not in hides it from list and refuses accept/dismiss',
    () =>
      run(
        Effect.gen(function* () {
          const fx = yield* makeFixture('private-move')
          const service = yield* makeService()
          const taskCommands = yield* TaskCommands

          const source = yield* fx.createTask('Billing retry alert', 'Alert when billing retries fail repeatedly')

          const candidate = yield* fx.createTask(
            'Billing retry alert noise',
            'Too many alerts on billing retry failures'
          )

          yield* service.upsert({
            workspaceId: fx.workspaceId,
            taskId: source.id,
            candidateTaskId: candidate.id,
            source: 'run',
            step: 'judge',
            verdict: 'duplicate_of',
            reason: 'Same billing retry alert'
          })

          // Move candidate to Private Team where viewer is NOT a member.
          yield* taskCommands
            .moveToTeam({
              workspaceId: fx.workspaceId,
              taskId: candidate.id,
              teamId: fx.privateTeam.id,
              actor: fx.ownerActor
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

          const listed = yield* service
            .list({
              workspaceId: fx.workspaceId,
              taskRef: source.id,
              actor: humanActor(fx.viewerId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

          expect(listed.items.some(item => item.candidateTaskId === candidate.id)).toBe(false)

          const acceptExit = yield* Effect.exit(
            service
              .accept({
                workspaceId: fx.workspaceId,
                taskRef: source.id,
                candidateRef: candidate.id,
                kind: 'duplicate',
                actor: humanActor(fx.viewerId)
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))
          )

          expect(Exit.isFailure(acceptExit)).toBe(true)

          if (Exit.isFailure(acceptExit)) {
            const err = Cause.findError(acceptExit.cause)

            expect(Result.isSuccess(err)).toBe(true)

            if (Result.isSuccess(err)) expect(err.success).toBeInstanceOf(ApplicationNotFoundError)
          }

          const dismissExit = yield* Effect.exit(
            service
              .dismiss({
                workspaceId: fx.workspaceId,
                taskRef: source.id,
                candidateRef: candidate.id,
                actor: humanActor(fx.viewerId)
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))
          )

          expect(Exit.isFailure(dismissExit)).toBe(true)

          if (Exit.isFailure(dismissExit)) {
            const err = Cause.findError(dismissExit.cause)

            expect(Result.isSuccess(err)).toBe(true)

            if (Result.isSuccess(err)) expect(err.success).toBeInstanceOf(ApplicationNotFoundError)
          }
        })
      )
  )

  it.effect('refuses autonomous Step actors on accept and dismiss', () =>
    run(
      Effect.gen(function* () {
        const fx = yield* makeFixture('step-actor')
        const service = yield* makeService()

        const source = yield* fx.createTask('Runner disk cleanup', 'Clean unused container layers on runner')
        const candidate = yield* fx.createTask('Prune old images on runner', 'Remove unused container layers from disk')

        for (const actor of [
          autonomousAgentActor('step-agent-1'),
          delegatedActor('step-delegated-1', fx.viewerId, true)
        ]) {
          const acceptExit = yield* Effect.exit(
            service
              .accept({
                workspaceId: fx.workspaceId,
                taskRef: source.id,
                candidateRef: candidate.id,
                kind: 'duplicate',
                actor
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))
          )

          expect(Exit.isFailure(acceptExit)).toBe(true)

          if (Exit.isFailure(acceptExit)) {
            const err = Cause.findError(acceptExit.cause)

            expect(Result.isSuccess(err)).toBe(true)

            if (Result.isSuccess(err)) {
              expect(err.success).toBeInstanceOf(ApplicationError)
              expect(err.success instanceof ApplicationError ? err.success.code : undefined).toBe('forbidden')
            }
          }

          const dismissExit = yield* Effect.exit(
            service
              .dismiss({
                workspaceId: fx.workspaceId,
                taskRef: source.id,
                candidateRef: candidate.id,
                actor
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))
          )

          expect(Exit.isFailure(dismissExit)).toBe(true)

          if (Exit.isFailure(dismissExit)) {
            const err = Cause.findError(dismissExit.cause)

            expect(Result.isSuccess(err)).toBe(true)

            if (Result.isSuccess(err)) {
              expect(err.success).toBeInstanceOf(ApplicationError)
              expect(err.success instanceof ApplicationError ? err.success.code : undefined).toBe('forbidden')
            }
          }
        }
      })
    )
  )

  it.effect('caps merged list items to limit and excludes candidates with existing duplicate/related edges', () =>
    run(
      Effect.gen(function* () {
        const fx = yield* makeFixture('list-cap-edges')
        const service = yield* makeService()
        const taskCommands = yield* TaskCommands

        const source = yield* fx.createTask('Queue retry storm', 'Retry storm on gateway timeout')
        const candA = yield* fx.createTask('Queue retry timeout A', 'Gateway timeout causes retry storm')
        const candB = yield* fx.createTask('Queue retry timeout B', 'Gateway timeout causes retry storm')
        const candC = yield* fx.createTask('Queue retry timeout C', 'Gateway timeout causes retry storm')
        const linkedOut = yield* fx.createTask('Queue retry already linked out', 'Gateway timeout retry storm')
        const linkedIn = yield* fx.createTask('Queue retry already linked in', 'Gateway timeout retry storm')

        for (const cand of [candA, candB, candC, linkedOut, linkedIn]) {
          yield* service.upsert({
            workspaceId: fx.workspaceId,
            taskId: source.id,
            candidateTaskId: cand.id,
            source: 'run',
            step: 'judge',
            verdict: 'duplicate_of',
            reason: 'Matches queue retry storm.'
          })
        }

        // Create duplicate/related edges outside suggestions in both directions.
        yield* taskCommands
          .addRelation({
            workspaceId: fx.workspaceId,
            taskId: source.id,
            relatedTaskId: linkedOut.id,
            kind: 'duplicate',
            actor: fx.ownerActor,
            cause: { kind: 'person', userId: UserId.make(fx.ownerId) }
          })
          .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

        yield* taskCommands
          .addRelation({
            workspaceId: fx.workspaceId,
            taskId: linkedIn.id,
            relatedTaskId: source.id,
            kind: 'related',
            actor: fx.ownerActor,
            cause: { kind: 'person', userId: UserId.make(fx.ownerId) }
          })
          .pipe(Effect.provideService(TeamReader, asPerson(fx.ownerId)))

        const listed = yield* service
          .list({
            workspaceId: fx.workspaceId,
            taskRef: source.id,
            limit: 2,
            actor: humanActor(fx.viewerId)
          })
          .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

        expect(listed.items).toHaveLength(2)

        const allListed = yield* service
          .list({
            workspaceId: fx.workspaceId,
            taskRef: source.id,
            limit: 10,
            actor: humanActor(fx.viewerId)
          })
          .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

        const returnedIds = new Set(allListed.items.map(item => item.candidateTaskId))

        expect(returnedIds.has(linkedOut.id)).toBe(false)
        expect(returnedIds.has(linkedIn.id)).toBe(false)
        expect(returnedIds.has(candA.id)).toBe(true)
        expect(returnedIds.has(candB.id)).toBe(true)
        expect(returnedIds.has(candC.id)).toBe(true)
      })
    )
  )

  it.effect('handles concurrent dismiss/dismiss and accept/dismiss without surfacing 23505', () =>
    run(
      Effect.gen(function* () {
        const fx = yield* makeFixture('concurrent-insert')
        const service = yield* makeService()

        const source = yield* fx.createTask('Concurrent seed task', 'Seed for race condition check')
        const dismissCand = yield* fx.createTask('Concurrent dismiss cand', 'No row yet before double dismiss')
        const acceptDismissCand = yield* fx.createTask('Concurrent accept dismiss cand', 'No row yet before race')

        const [d1, d2] = yield* Effect.all(
          [
            service
              .dismiss({
                workspaceId: fx.workspaceId,
                taskRef: source.id,
                candidateRef: dismissCand.id,
                actor: humanActor(fx.viewerId)
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId))),
            service
              .dismiss({
                workspaceId: fx.workspaceId,
                taskRef: source.id,
                candidateRef: dismissCand.id,
                actor: humanActor(fx.viewerId)
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))
          ],
          { concurrency: 'unbounded' }
        )

        expect(d1.state).toBe('dismissed')
        expect(d2.state).toBe('dismissed')
        expect(d1.id).toBe(d2.id)

        const [acceptExit, dismissExit] = yield* Effect.all(
          [
            Effect.exit(
              service
                .accept({
                  workspaceId: fx.workspaceId,
                  taskRef: source.id,
                  candidateRef: acceptDismissCand.id,
                  kind: 'related',
                  actor: humanActor(fx.viewerId)
                })
                .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))
            ),
            Effect.exit(
              service
                .dismiss({
                  workspaceId: fx.workspaceId,
                  taskRef: source.id,
                  candidateRef: acceptDismissCand.id,
                  actor: humanActor(fx.viewerId)
                })
                .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))
            )
          ],
          { concurrency: 'unbounded' }
        )

        // Exactly one wins and the other fails with ApplicationError('relation_suggestion_already_decided').
        const successes = [Exit.isSuccess(acceptExit), Exit.isSuccess(dismissExit)].filter(Boolean)

        expect(successes).toHaveLength(1)

        const loserCause = Exit.isFailure(acceptExit)
          ? acceptExit.cause
          : Exit.isFailure(dismissExit)
            ? dismissExit.cause
            : undefined

        expect(loserCause).toBeDefined()

        if (loserCause !== undefined) {
          const err = Cause.findError(loserCause)

          expect(Result.isSuccess(err)).toBe(true)

          if (Result.isSuccess(err)) {
            expect(err.success).toBeInstanceOf(ApplicationError)
            expect(err.success instanceof ApplicationError ? err.success.code : undefined).toBe(
              'relation_suggestion_already_decided'
            )
          }
        }
      })
    )
  )

  it.effect(
    'records a task_suggestions impression on list(), stores impressionId on accept/dismiss, and refuses cross-workspace impressionId (KIT-894)',
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const fx = yield* makeFixture('impressions')
          const otherFx = yield* makeFixture('impressions-other')
          const service = yield* makeService()

          const source = yield* fx.createTask('Billing webhook timeout', 'Retry timeout on billing webhook')
          const candAccept = yield* fx.createTask('Billing webhook retry bug', 'Retry timeout on billing webhook')
          const candDismiss = yield* fx.createTask('Billing webhook backoff', 'Retry timeout on billing webhook')

          const listed = yield* service
            .list({
              workspaceId: fx.workspaceId,
              taskRef: source.id,
              actor: humanActor(fx.viewerId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

          expect(listed.impressionId).toBeDefined()
          const impressionId = listed.impressionId ?? ''

          const [impRow] = yield* db.select().from(similarImpressions).where(eq(similarImpressions.id, impressionId))

          expect(impRow).toMatchObject({
            id: impressionId,
            workspaceId: fx.workspaceId,
            callSite: 'task_suggestions',
            unitKind: 'task',
            unitId: source.id,
            actorType: 'human',
            actorId: fx.viewerId
          })

          // Cross-workspace impressionId is rejected with 404
          const otherList = yield* service
            .list({
              workspaceId: otherFx.workspaceId,
              taskRef: (yield* otherFx.createTask('Other task', 'other')).id,
              actor: humanActor(otherFx.viewerId)
            })
            .pipe(Effect.provideService(TeamReader, asPerson(otherFx.viewerId)))

          const crossWsExit = yield* Effect.exit(
            service
              .accept({
                workspaceId: fx.workspaceId,
                taskRef: source.id,
                candidateRef: candAccept.id,
                kind: 'related',
                actor: humanActor(fx.viewerId),
                impressionId: otherList.impressionId
              })
              .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))
          )

          expect(Exit.isFailure(crossWsExit)).toBe(true)

          if (Exit.isFailure(crossWsExit)) {
            const err = Cause.findError(crossWsExit.cause)

            expect(Result.isSuccess(err)).toBe(true)

            if (Result.isSuccess(err)) expect(err.success).toBeInstanceOf(ApplicationNotFoundError)
          }

          // Accept stores impressionId
          const accepted = yield* service
            .accept({
              workspaceId: fx.workspaceId,
              taskRef: source.id,
              candidateRef: candAccept.id,
              kind: 'related',
              actor: humanActor(fx.viewerId),
              impressionId
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

          expect(accepted.suggestion.impressionId).toBe(impressionId)

          // Dismiss stores impressionId
          const dismissed = yield* service
            .dismiss({
              workspaceId: fx.workspaceId,
              taskRef: source.id,
              candidateRef: candDismiss.id,
              actor: humanActor(fx.viewerId),
              impressionId
            })
            .pipe(Effect.provideService(TeamReader, asPerson(fx.viewerId)))

          expect(dismissed.impressionId).toBe(impressionId)
        })
      )
  )
})
