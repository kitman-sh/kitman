import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  missions as projects,
  tasks,
  teams,
  memories,
  members,
  notifications,
  organizations,
  runs,
  stepAttempts,
  transcriptEntries,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { InboxQueries } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, desc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import {
  CitedProposalAccess,
  CitedProposalAccessLive,
  recordCitations,
  transcriptsForRun,
  type Readable
} from './cited-proposals'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { EventServiceLive } from './event.service'
import { schedulesOfLoop, setOfferedSchedule } from './loop-schedule'
import { ProgramEventsLive } from './program-events'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { ScheduleDispatcherLive } from './schedule-dispatcher'
import { ScheduleHost, ScheduleHostLive } from './schedule-host'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `cited-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const app = `${id}-app`

const web = `${id}-web`

/** Reads both repositories. */
const broad = `${id}-broad`

/** Reads only `app`. */
const narrow = `${id}-narrow`

/** Deployed the Loop; a Schedule someone else turned on never acts for them. */
const deployer = `${id}-deployer`

const loopId = `${id}-retrospective`

/** The Loop of the Runs the retrospective reads. */
const workLoopId = `${id}-work`

const offer = { rule: { frequency: 'weekly' as const, daysOfWeek: [1], hour: 9, minute: 0 }, timezone: 'UTC' }

const loopsOf = () => new Map([[loopId, offer]])

/** ForgeContentAccess substituted per Team. */
const access = new Map([
  [broad, new Set([app, web])],
  [narrow, new Set([app])]
])

const readableAs =
  (userId: string): Readable =>
  scope =>
    Effect.succeed(scope.teamId !== undefined && (access.get(userId)?.has(scope.teamId) ?? false))

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db
    .insert(teams)
    .values({ id: `${id}-team`, organizationId: workspaceId, name: 'Team', createdAt: now, updatedAt: now })

  for (const teamId of [app, web])
    yield* db.insert(teams).values({ id: teamId, organizationId: workspaceId, name: teamId, createdAt: now })

  for (const userId of [broad, narrow, deployer]) {
    yield* db.insert(users).values({ id: userId, name: userId, email: `${userId}@example.com` })
    yield* db.insert(members).values({ id: `${userId}-member`, organizationId: workspaceId, userId, createdAt: now })
  }

  yield* deployedLoop({
    workspaceId,
    digest: 'c'.repeat(64),
    loopSlug: loopId,
    manifest: {
      id: loopId,
      title: 'Retrospective',
      input: { type: 'object' },
      output: {},
      agents: {},
      checkout: 'none',
      when: [],
      offers: [],
      capabilities: ['read_transcripts', 'propose'],
      schedule: offer
    },
    bundle: 'retrospective',
    deployedForUserId: deployer
  })

  yield* deployedLoop({
    workspaceId,
    digest: 'd'.repeat(64),
    loopSlug: workLoopId,
    manifest: {
      id: workLoopId,
      title: 'Work',
      input: { type: 'object' },
      output: {},
      agents: {},
      checkout: 'none',
      when: [],
      offers: [],
      capabilities: []
    },
    bundle: 'work',
    deployedForUserId: deployer
  })
})

contract('Proposals that cite Transcripts, against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = Layer.merge(KitmanDbLive, TasksLive).pipe(Layer.provide(client))
  const programEvents = ProgramEventsLive.pipe(Layer.provide(database))
  const events = EventServiceLive.pipe(Layer.provide(Layer.mergeAll(programEvents, database)))

  const schedules = ScheduleHostLive.pipe(
    Layer.provide(Layer.mergeAll(database, ScheduleDispatcherLive.pipe(Layer.provide(database)), events))
  )

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      ProgramRunStoreLive.pipe(Layer.provide(database)),
      schedules,
      CitedProposalAccessLive.pipe(Layer.provide(database))
    )
  )

  type Services = KitmanDb | InboxQueries | ProgramRunStore | ScheduleHost | CitedProposalAccess

  const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  /**
   * A Run of the Loop in `teamId` that failed, or completed after a retried Step, or completed at once, with one
   * Transcript entry saying `text`.
   */
  const settled = (
    teamId: string,
    text: string,
    ended: 'failed' | 'retried' | 'clean' = 'failed',
    options: { readonly loop?: string; readonly parentRunId?: string; readonly entries?: number } = {}
  ) =>
    run(
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const store = yield* ProgramRunStore
        const now = toDate(wallClockMillis())

        const admitted = yield* store.admit({
          workspaceId,
          teamId,
          loop: options.loop ?? workLoopId,
          input: {},
          actor: { actorType: 'human', actorId: deployer },
          requestedByUserId: deployer
        })

        if (options.parentRunId !== undefined)
          yield* db.update(runs).set({ parentRunId: options.parentRunId }).where(eq(runs.id, admitted.id))

        const stepAttemptId = createId()

        yield* db
          .update(runs)
          .set(ended === 'failed' ? { status: 'failed', failureSummary: text } : { status: 'completed' })
          .where(eq(runs.id, admitted.id))
        yield* db.insert(stepAttempts).values({
          id: stepAttemptId,
          workspaceId,
          teamId,
          runId: admitted.id,
          stepKey: 'implement',
          sequence: 0,
          required: false,
          outputRejections: 0,
          reviewEvidenceJson: [],
          attempt: ended === 'retried' ? 2 : 1,
          status: ended === 'failed' ? 'failed' : 'completed',
          inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
          executionJson: { agent: { id: 'implementer' }, metadata: {} },
          deferredName: `implement-${admitted.id}`,
          checkout: 'none',
          createdAt: now,
          updatedAt: now
        })
        yield* db.insert(transcriptEntries).values(
          Array.from({ length: options.entries ?? 1 }, (_, index) => ({
            stepAttemptId,
            sequence: index + 1,
            runId: admitted.id,
            workspaceId,
            eventJson: { kind: 'tool_result' as const, callId: `call-${index + 1}`, output: text },
            createdAt: now
          }))
        )

        return { runId: admitted.id, stepAttemptId, sequence: 1 }
      })
    )

  /** What the person sees in their Inbox, with the cited proposals Knowledge leaves out for them. */
  const seenBy = (userId: string) =>
    run(
      Effect.gen(function* () {
        const hidden = yield* (yield* CitedProposalAccess).hidden({ workspaceId, readable: readableAs(userId) })
        const inbox = yield* InboxQueries
        const recipient = { workspaceId, userId: UserId.make(userId), hidden }

        return {
          items: (yield* inbox.items({ ...recipient, filter: 'inbox' })).map(item => item.subject),
          counts: yield* inbox.counts(recipient),
          hiddenFromKnowledge: hidden
        }
      })
    )

  it.live(
    'shows a proposal citing Transcripts in two repositories only to members who may read both, nowhere else, not even as a count',
    () =>
      Effect.gen(function* () {
        const fromApp = yield* settled(app, 'bun test: cannot connect to Postgres')
        const fromWeb = yield* settled(web, 'bun test: cannot connect to Postgres')
        const memoryId = `${id}-memory`
        const uncited = `${id}-uncited-proposal`
        const now = toDate(wallClockMillis())

        yield* run(
          Effect.gen(function* () {
            const db = yield* KitmanDb

            yield* db.transaction(tx =>
              Effect.gen(function* () {
                yield* tx.insert(memories).values({
                  id: memoryId,
                  workspaceId,
                  scopeType: 'team',
                  scopeId: app,
                  content: 'Start Postgres before `bun test`.',
                  status: 'proposed',
                  sourceType: 'run',
                  createdByActorType: 'delegated_agent',
                  createdByActorId: `run:${id}`,
                  createdAt: now,
                  updatedAt: now
                })
                yield* recordCitations(tx, {
                  workspaceId,
                  runId: fromApp.runId,
                  step: 'propose-1',
                  subject: { kind: 'memory', id: memoryId },
                  citations: [fromApp, fromWeb]
                })
              })
            )

            for (const [userId, subject] of [
              [broad, { kind: 'memory', id: memoryId }],
              [narrow, { kind: 'memory', id: memoryId }],
              [broad, { kind: 'proposal', id: uncited }],
              [narrow, { kind: 'proposal', id: uncited }]
            ] as const)
              yield* db.insert(notifications).values({
                id: createId(),
                recipientUserId: userId,
                workspaceId,
                kind: 'proposal_waiting',
                subjectKind: subject.kind,
                subjectId: subject.id,
                cause: 'proposed',
                payloadJson: { proposalTitle: 'Proposed' },
                createdAt: now
              })
          })
        )

        const both = yield* seenBy(broad)

        expect(both.items).toEqual(
          expect.arrayContaining([
            { kind: 'memory', id: memoryId },
            { kind: 'proposal', id: uncited }
          ])
        )
        expect(both.counts).toEqual({ items: 2, unread: 2 })
        expect(both.hiddenFromKnowledge).toEqual([])

        const one = yield* seenBy(narrow)

        expect(one.items).toEqual([{ kind: 'proposal', id: uncited }])
        expect(one.counts).toEqual({ items: 1, unread: 1 })
        expect(one.hiddenFromKnowledge).toEqual([{ kind: 'memory', id: memoryId }])
      }),
    30_000
  )

  it.live('a scheduled Run acts for, and reads Transcripts as, the creator of the Schedule version that fired', () =>
    Effect.gen(function* () {
      const fromApp = yield* settled(app, 'TS2345 in src/refunds.ts')
      const fromWeb = yield* settled(web, 'TS2345 in src/cart.ts')
      const retried = yield* settled(app, 'Port 5432 refused', 'retried')
      const clean = yield* settled(app, 'All green', 'clean')
      const earlierRetrospective = yield* settled(app, 'An earlier retrospective', 'clean', { loop: loopId })

      const state = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.transaction(tx => setOfferedSchedule(tx, { workspaceId, loopId, offer, on: true, userId: narrow }))

          return (yield* schedulesOfLoop(db, { workspaceId, loopId, loopsOf, now: toDate(wallClockMillis()) })).schedule
        })
      )

      expect(state).toMatchObject({ ...offer, on: true, nextRunAt: expect.any(String) })

      const firesAt = toDate(Date.parse(state?.nextRunAt ?? '') + 60_000).toISOString()

      expect(
        yield* run(ScheduleHost.use(host => host.tick({ now: firesAt, receivedAt: firesAt, workspaceId })))
      ).toEqual({ checked: 1, admitted: 1 })

      const asked: string[] = []

      const read = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          const [scheduled] = yield* db
            .select()
            .from(runs)
            .where(and(eq(runs.workspaceId, workspaceId), eq(runs.loopId, loopId), eq(runs.status, 'running')))
            .orderBy(desc(runs.createdAt))
            .limit(1)

          if (scheduled === undefined) return yield* Effect.die('the Schedule started no Run')

          return {
            actsFor: scheduled.triggerJson.metadata?.requestedByUserId,
            runs: yield* transcriptsForRun(db, {
              run: scheduled,
              days: 7,
              readableAs: userId => (asked.push(userId), readableAs(userId))
            })
          }
        })
      )

      expect(read.actsFor).toBe(narrow)
      expect(asked).toEqual([narrow])
      expect(read.runs.map(entry => entry.runId)).toContain(fromApp.runId)
      expect(read.runs.map(entry => entry.runId)).not.toContain(fromWeb.runId)
      expect(read.runs.map(entry => entry.runId)).not.toContain(earlierRetrospective.runId)
      expect(read.runs.find(entry => entry.runId === clean.runId)).toMatchObject({ status: 'completed' })
      expect(read.runs.find(entry => entry.runId === clean.runId)).not.toHaveProperty('retried')
      expect(read.runs.find(entry => entry.runId === retried.runId)).toEqual(
        expect.objectContaining({ status: 'completed', retried: true })
      )
      expect(read.runs.find(entry => entry.runId === retried.runId)).not.toHaveProperty('failure')
      expect(read.runs.find(entry => entry.runId === fromApp.runId)).toMatchObject({
        status: 'failed',
        teamId: app,
        rootRunId: fromApp.runId,
        failure: 'TS2345 in src/refunds.ts',
        entries: [
          { stepAttemptId: fromApp.stepAttemptId, sequence: 1, kind: 'tool_result', text: 'TS2345 in src/refunds.ts' }
        ]
      })

      const off = yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.transaction(tx => setOfferedSchedule(tx, { workspaceId, loopId, offer, on: false, userId: broad }))

          return (yield* schedulesOfLoop(db, { workspaceId, loopId, loopsOf, now: toDate(wallClockMillis()) })).schedule
        })
      )

      expect(off).toEqual({ ...offer, on: false, optIns: [] })
    })
  )

  /**
   * What a Run of the retrospective, acting for `userId`, reads of the last week, of `teamId` and of `projectId`'s
   * Tasks when given, checking it can read `fileIntoProjectId` when given.
   */
  const reading = (userId: string, teamId?: string, projectId?: string, fileIntoProjectId?: string) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const store = yield* ProgramRunStore

      const reader = yield* store.admit({
        workspaceId,
        loop: loopId,
        input: {},
        actor: { actorType: 'human', actorId: userId },
        requestedByUserId: userId
      })

      const [row] = yield* db.select().from(runs).where(eq(runs.id, reader.id)).limit(1)

      if (row === undefined) return yield* Effect.die('no reader Run')

      return yield* transcriptsForRun(db, {
        run: row,
        days: 7,
        ...(teamId === undefined ? undefined : { teamId }),
        ...(projectId === undefined ? undefined : { projectId }),
        ...(fileIntoProjectId === undefined ? undefined : { fileIntoProjectId }),
        readableAs
      })
    })

  const readAs = (userId: string, teamId?: string, projectId?: string) => run(reading(userId, teamId, projectId))

  /** Why a Run acting for `userId` cannot read `projectId`'s Runs. */
  const refusedAs = (userId: string, projectId: string) =>
    Effect.promise(() => runtime.runPromise(Effect.flip(reading(userId, undefined, projectId))))

  /** Why a Run acting for `userId` cannot file into `projectId`. */
  const refusedFilingAs = (userId: string, projectId: string) =>
    Effect.promise(() => runtime.runPromise(Effect.flip(reading(userId, undefined, undefined, projectId))))

  it.live('reads one Team’s Runs in the query, leaving out other Teams’ even where the person may read them', () =>
    Effect.gen(function* () {
      const fromApp = yield* settled(app, 'Scoped to app')
      const fromWeb = yield* settled(web, 'Scoped to web')

      const read = yield* readAs(broad, app)
      const runIds = read.map(entry => entry.runId)

      expect(runIds).toContain(fromApp.runId)
      expect(runIds).not.toContain(fromWeb.runId)
      expect(read.every(entry => entry.teamId === app)).toBe(true)
      expect((yield* readAs(broad)).map(entry => entry.runId)).toContain(fromWeb.runId)
    })
  )

  it.live('reads only the Runs of one Project’s Tasks when it names a Project', () =>
    Effect.gen(function* () {
      const projectId = `${id}-project`
      const planned = yield* settled(app, 'Scoped to the Project')
      const unplanned = yield* settled(app, 'Outside the Project')

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const taskId = `${id}-project-task`

          yield* seedTeam(db, { workspaceId, teamId: app, key: 'APP' })
          yield* seedTask(db, { id: taskId, workspaceId, teamId: app, key: 'APP', number: 1 })
          yield* db.insert(projects).values({ id: projectId, workspaceId, name: 'Release', status: 'active' })
          yield* db.update(tasks).set({ missionId: projectId }).where(eq(tasks.id, taskId))
          yield* db.update(runs).set({ taskId }).where(eq(runs.id, planned.runId))
        })
      )

      const runIds = (yield* readAs(broad, undefined, projectId)).map(entry => entry.runId)

      expect(runIds).toEqual([planned.runId])
      expect(runIds).not.toContain(unplanned.runId)
    })
  )

  it.live('refuses a private Project the person the Run acts for is not a member of, as if it did not exist', () =>
    Effect.gen(function* () {
      const projectId = `${id}-private-project`

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .insert(projects)
            .values({ id: projectId, workspaceId, name: 'Private', status: 'active', visibility: 'private' })
        )
      )

      const hidden = yield* refusedAs(broad, projectId)
      const missing = yield* refusedAs(broad, `${id}-no-project`)

      expect(hidden.message).toBe('Project not found')
      expect(missing.message).toBe('Project not found')
      expect((yield* refusedFilingAs(broad, projectId)).message).toBe('Project not found')
      expect((yield* refusedFilingAs(broad, `${id}-no-project`)).message).toBe('Project not found')
    })
  )

  it.live('gives a Child Run, however deep, the top-level Run it is part of', () =>
    Effect.gen(function* () {
      const build = yield* settled(app, 'Build failed')
      const review = yield* settled(app, 'Review failed', 'failed', { parentRunId: build.runId })
      const fix = yield* settled(app, 'Fix failed', 'failed', { parentRunId: review.runId })

      const read = yield* readAs(broad, app)
      const rootOf = new Map(read.map(entry => [entry.runId, entry.rootRunId]))

      expect(rootOf.get(build.runId)).toBe(build.runId)
      expect(rootOf.get(review.runId)).toBe(build.runId)
      expect(rootOf.get(fix.runId)).toBe(build.runId)
    })
  )

  it.live(
    'counts each Run an earlier retrospective started as work of its own, not as part of that retrospective',
    () =>
      Effect.gen(function* () {
        const retrospective = yield* settled(app, 'An earlier retrospective', 'clean', { loop: loopId })
        const first = yield* settled(app, 'Improvement one', 'failed', { parentRunId: retrospective.runId })
        const second = yield* settled(app, 'Improvement two', 'failed', { parentRunId: retrospective.runId })
        const review = yield* settled(app, 'Its review', 'failed', { parentRunId: first.runId })

        const rootOf = new Map((yield* readAs(broad, app)).map(entry => [entry.runId, entry.rootRunId]))

        expect(rootOf.get(first.runId)).toBe(first.runId)
        expect(rootOf.get(second.runId)).toBe(second.runId)
        expect(rootOf.get(review.runId)).toBe(first.runId)
        expect(rootOf.has(retrospective.runId)).toBe(false)
      })
  )

  it.live(
    'keeps an over-cap read’s digest under the journal cap, every attempt from start to end, counting what it left out',
    () =>
      Effect.gen(function* () {
        const huge = `npm ERR! ${'x'.repeat(10_000)}`
        const big = yield* Effect.forEach([1, 2, 3], () => settled(web, huge, 'failed', { entries: 400 }))

        const read = yield* readAs(broad, web)

        const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(read)

        expect(Buffer.byteLength(encoded)).toBeLessThan(262_144)

        for (const { runId } of big) {
          const digested = read.find(entry => entry.runId === runId)
          const sequences = digested?.entries.map(entry => entry.sequence) ?? []

          expect(sequences[0]).toBe(1)
          expect(sequences.at(-1)).toBe(400)
          expect(Math.max(...(digested?.entries.map(entry => entry.text.length) ?? []))).toBeLessThan(200)
          expect(digested?.omitted).toBe(400 - sequences.length)
        }
      }),
    60_000
  )
})
