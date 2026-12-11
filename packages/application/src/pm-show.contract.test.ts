import { describe, expect, it } from '@effect/vitest'
import { createId, journalSuccess } from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  members,
  missionMembers,
  missions,
  organizations,
  pmRuns,
  runJournalActivities,
  runs,
  stepAttempts,
  taskReleases,
  tasks as taskRows,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands, VisionCommands } from '@kitman/tasks/application'
import { MissionId, TeamId, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { testLoop, type RecordedEvent } from '@kitman-sh/sdk/loop'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { MissionEventsLive } from './mission-events'
import type { PmSubject } from './pm'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { VisionEventAdmissionLive } from './vision-events'
import pm from '../../../kits/software-engineering/src/pm'
import pmMission from '../../../kits/software-engineering/src/pm-mission'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `pm-show-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const owner = UserId.make(`${id}-owner`)

const insider = UserId.make(`${id}-insider`)

const outsider = UserId.make(`${id}-outsider`)

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const ports = Layer.mergeAll(VisionEventAdmissionLive, MissionEventsLive).pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    ProgramRunStoreLive,
    Layer.merge(database, TasksLive.pipe(Layer.provide(ports), Layer.provideMerge(client)))
  )
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const as = (person: string): Actor => ({ type: 'human', id: person })

const db = <A, E>(use: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => run(Effect.flatMap(KitmanDb, use))

/** Minutes after a fixed start, as the windows and releases below are placed. */
const base = toDate(wallClockMillis() - 24 * 60 * 60 * 1000)

const at = (minutes: number) => toDate(base.getTime() + minutes * 60_000)

let teamId = TeamId.make('')

const seed = Effect.gen(function* () {
  const kitman = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* kitman.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })

  for (const person of [owner, insider, outsider]) {
    yield* kitman.insert(users).values({ id: person, name: person, email: `${person}@example.com` })
    yield* kitman
      .insert(members)
      .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, role: 'member', createdAt: now })
  }

  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:pm`, 'hex'),
    loopSlug: 'pm',
    manifest: {
      id: 'pm',
      capabilities: ['call'],
      checkout: 'none',
      input: { type: 'object', properties: { visionId: { type: 'string' }, missionId: { type: 'string' } } }
    },
    bundle: 'pm'
  })

  const team = yield* Effect.flatMap(TeamCommands, teams =>
    teams.createFirstTeam({ workspaceId, name: 'Platform', member: owner, actor: as(owner) })
  )

  teamId = team.id
})

let seeded: Promise<void> | undefined

const seedOnce = Effect.promise(() => (seeded ??= runtime.runPromise(seed)))

const visionOf = (name: string) =>
  run(
    Effect.map(
      Effect.flatMap(VisionCommands, commands =>
        commands.create({ workspaceId, name, status: 'active', ownerId: owner, actor: as(owner) })
      ),
      vision => vision.id
    )
  )

const missionOf = (
  name: string,
  options: { readonly visionId?: string; readonly privateTo?: readonly string[] } = {}
) =>
  Effect.gen(function* () {
    const missionId = MissionId.make(`${id}-${createId()}`)

    yield* db(kitman =>
      Effect.gen(function* () {
        yield* kitman.insert(missions).values({
          id: missionId,
          workspaceId,
          name,
          status: 'active',
          leadId: owner,
          visibility: options.privateTo === undefined ? 'workspace' : 'private',
          visionId: options.visionId ?? null
        })

        for (const person of options.privateTo ?? [])
          yield* kitman.insert(missionMembers).values({ missionId, userId: person })
      })
    )

    return missionId
  })

/** A PM Run of the subject, on from `from` until `to` (still on when left out), started and then placed in time. */
const pmRunOf = (subject: PmSubject, from: number, to?: number) =>
  Effect.gen(function* () {
    const started = yield* run(
      Effect.flatMap(ProgramRunStore, store =>
        store.startPm({ workspaceId, subject, personId: owner, idempotencyKey: createId() })
      )
    )

    if (to !== undefined)
      yield* run(Effect.flatMap(ProgramRunStore, store => store.stopPm({ workspaceId, subject, personId: owner })))

    yield* db(kitman =>
      kitman
        .update(pmRuns)
        .set({ startedAt: at(from), endedAt: to === undefined ? null : at(to) })
        .where(eq(pmRuns.runId, started.runId))
    )

    return started.runId
  })

/** A Run like `like`, of `loopId`, below `parentRunId` when given; a `pm-mission` one drives `missionId`. */
const runLike = (
  like: string,
  loopId: string,
  options: { readonly parentRunId?: string; readonly missionId?: string } = {}
) =>
  db(kitman =>
    Effect.gen(function* () {
      const [parent] = yield* kitman.select().from(runs).where(eq(runs.id, like)).limit(1)
      const runId = createId()

      if (parent === undefined) return yield* Effect.die('No Run to copy')

      yield* kitman.insert(runs).values({
        ...parent,
        id: runId,
        loopId,
        parentRunId: options.parentRunId ?? null,
        inputJson: options.missionId === undefined ? {} : { missionId: options.missionId },
        startKey: null,
        status: 'running'
      })

      return runId
    })
  )

/** An agent Step attempt of the Run that reported these tokens, or none. */
const attempt = (runId: string, tokens: readonly [number, number, number] | 'none') =>
  db(kitman => {
    const now = toDate(wallClockMillis())
    const attemptId = createId()

    return kitman.insert(stepAttempts).values({
      id: attemptId,
      workspaceId,
      runId,
      stepKey: `step-${attemptId}`,
      sequence: 0,
      required: false,
      outputRejections: 0,
      reviewEvidenceJson: [],
      attempt: 1,
      status: 'completed',
      inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
      executionJson: { agent: { id: 'pm' }, metadata: {} },
      deferredName: `deferred-${attemptId}`,
      checkout: 'none',
      startedAt: now,
      completedAt: now,
      ...(tokens === 'none'
        ? { tokensReported: false }
        : { tokensReported: true, inputTokens: tokens[0], outputTokens: tokens[1], cachedTokens: tokens[2] }),
      createdAt: now,
      updatedAt: now
    })
  })

/** A Task of the Team now in `missionId`, released at `minutes` while it was in `releasedIn`. */
const releasedTask = (missionId: string, minutes: number, releasedIn: string = missionId) =>
  Effect.gen(function* () {
    const task = yield* run(
      Effect.flatMap(TaskCommands, commands =>
        commands.create({
          workspaceId,
          teamId,
          title: `Task ${createId()}`,
          origin: { kind: 'manual' },
          actor: as(owner)
        })
      )
    )

    yield* db(kitman =>
      Effect.gen(function* () {
        yield* kitman.update(taskRows).set({ missionId }).where(eq(taskRows.id, task.id))
        yield* kitman.insert(taskReleases).values({
          id: createId(),
          workspaceId,
          taskId: task.id,
          missionId: releasedIn,
          releaseTag: 'v1.0.0',
          releasedAt: at(minutes),
          createdAt: at(minutes)
        })
      })
    )

    return task.id
  })

/** Stores a Run's journal of activities, as its Runner reports it. */
const storeJournal = (runId: string, activities: { readonly [key: string]: JsonValue }) =>
  db(kitman =>
    kitman.insert(runJournalActivities).values(
      Object.entries(activities).map(([key, exit]) => {
        const split = key.lastIndexOf('/')

        return { runId, name: key.slice(0, split), attempt: Number(key.slice(split + 1)), exitJson: exit }
      })
    )
  )

/** Journals an action on the Run, as `action` does. */
const journalAction = (runId: string, name: string, entry: JsonValue) =>
  db(kitman =>
    kitman
      .insert(runJournalActivities)
      .values({ runId, name: `action/${name}`, attempt: 1, exitJson: journalSuccess(entry) })
  )

const show = (subject: PmSubject, reader?: string, page: { readonly cursor?: string; readonly limit?: number } = {}) =>
  run(
    Effect.flatMap(ProgramRunStore, store => store.showPm({ workspaceId, subject, ...page })).pipe(
      Effect.provideService(TeamReader, reader === undefined ? undefined : { person: reader })
    )
  )

contract("a PM's state, actions and spend, against Postgres", () => {
  it.live(
    'sums tokens across two PM Runs of one Vision and their Child Runs, but no Plan, Build or take-over Run, per Task released while either was on',
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const visionId = yield* visionOf('Restarted')
        const subject = { kind: 'vision', id: visionId } as const
        const missionId = yield* missionOf('Shipping', { visionId })

        const first = yield* pmRunOf(subject, 10, 20)
        const second = yield* pmRunOf(subject, 30)
        const firstChild = yield* runLike(first, 'pm-mission', { parentRunId: first, missionId })
        const secondChild = yield* runLike(second, 'pm-mission', { parentRunId: second, missionId })

        yield* attempt(first, [100, 10, 1])
        yield* attempt(firstChild, [200, 20, 2])
        yield* attempt(second, [300, 30, 3])
        yield* attempt(secondChild, [400, 40, 4])

        const plan = yield* runLike(second, 'plan')
        const build = yield* runLike(second, 'build')
        const takeOver = yield* runLike(second, 'take-over', { parentRunId: second })

        for (const excluded of [plan, build, takeOver]) yield* attempt(excluded, [5000, 500, 50])

        yield* releasedTask(missionId, 5)
        yield* releasedTask(missionId, 15)
        yield* releasedTask(missionId, 25)
        yield* releasedTask(missionId, 35)

        const shown = yield* show(subject, owner)

        expect(shown).toMatchObject({ state: 'running', runId: second })
        expect(shown.spend).toEqual({
          tokens: { input: '1000', output: '100', cached: '10' },
          unreportedAttempts: 0,
          releasedTasks: 2,
          perTask: { input: '500', output: '50', cached: '5', incomplete: false }
        })
      })
  )

  it.live(
    'counts a Task released into the Mission while its PM was on, but not one released before, nor one released in another Mission and moved in',
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const missionId = yield* missionOf('Standalone')
        const elsewhere = yield* missionOf('Elsewhere')
        const subject = { kind: 'mission', id: missionId } as const

        yield* pmRunOf(subject, 100)

        yield* releasedTask(missionId, 50)
        yield* releasedTask(missionId, 150)
        yield* releasedTask(missionId, 160, elsewhere)

        expect((yield* show(subject, owner)).spend.releasedTasks).toBe(1)
      })
  )

  it.live(
    'marks spend incomplete when a PM Step attempt has no token report, and per Task none yet with none released',
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const missionId = yield* missionOf('Unreported')
        const subject = { kind: 'mission', id: missionId } as const
        const pm = yield* pmRunOf(subject, 200)

        yield* attempt(pm, [10, 1, 0])
        yield* attempt(pm, 'none')

        expect((yield* show(subject)).spend).toEqual({
          tokens: { input: '10', output: '1', cached: '0' },
          unreportedAttempts: 1,
          releasedTasks: 0,
          perTask: 'none yet'
        })

        yield* releasedTask(missionId, 210)

        expect((yield* show(subject)).spend.perTask).toEqual({
          input: '10',
          output: '1',
          cached: '0',
          incomplete: true
        })
      })
  )

  it.live(
    "gives a reader who cannot see a Vision's private Mission none of its Child Run's tokens, released Tasks or actions, and a member all three",
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const visionId = yield* visionOf('With a private Mission')
        const subject = { kind: 'vision', id: visionId } as const
        const open = yield* missionOf('Open', { visionId })
        const hidden = yield* missionOf('Hidden', { visionId, privateTo: [owner, insider] })
        const pm = yield* pmRunOf(subject, 300)
        const openChild = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId: open })
        const hiddenChild = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId: hidden })

        yield* attempt(openChild, [10, 1, 0])
        yield* attempt(hiddenChild, [90, 9, 0])
        yield* releasedTask(open, 310)
        yield* releasedTask(hidden, 320)

        const action = (missionId: string, minutes: number) => ({
          v: 1,
          at: at(minutes).toISOString(),
          kind: 'mission.status_changed',
          subject: { type: 'mission', id: missionId },
          reason: 'Read mission.status_changed'
        })

        const started = (missionId: string, minutes: number) => ({
          v: 1,
          at: at(minutes).toISOString(),
          kind: 'child_started',
          subject: { type: 'mission', id: missionId },
          reason: 'Its Mission is active'
        })

        yield* journalAction(pm, 'child_started:open', started(open, 301))
        yield* journalAction(pm, 'child_started:hidden', started(hidden, 302))
        yield* journalAction(openChild, 'event:1', action(open, 311))
        yield* journalAction(hiddenChild, 'event:2', action(hidden, 321))

        const outside = yield* show(subject, outsider)

        expect(outside.spend).toMatchObject({ tokens: { input: '10', output: '1', cached: '0' }, releasedTasks: 1 })
        expect(outside.actions.items.map(item => [item.subject.id, item.runId])).toEqual([
          [open, openChild],
          [open, pm]
        ])

        const inside = yield* show(subject, insider)

        expect(inside.spend).toMatchObject({ tokens: { input: '100', output: '10', cached: '0' }, releasedTasks: 2 })
        expect(inside.actions.items.map(item => [item.subject.id, item.runId])).toEqual([
          [hidden, hiddenChild],
          [open, openChild],
          [hidden, pm],
          [open, pm]
        ])
      })
  )

  it.live('reads actions with reasons, newest first, from the journals a pm and a pm-mission testLoop run wrote', () =>
    Effect.gen(function* () {
      yield* seedOnce
      const missionId = yield* missionOf('Journaled')
      const subject = { kind: 'mission', id: missionId } as const
      const pmRun = yield* pmRunOf(subject, 600)
      const child = yield* runLike(pmRun, 'pm-mission', { parentRunId: pmRun, missionId })
      const later = toDate(wallClockMillis() + 60_000).toISOString()

      const event = (sequence: number, type: string, data: RecordedEvent['data']): RecordedEvent => ({
        sequence,
        id: `${type}:${sequence}`,
        type,
        occurredAt: later,
        correlation: { missionId },
        data
      })

      const parent = yield* testLoop(pm, {
        input: { missionId },
        hostSteps: {
          missions: {
            missions: [{ id: missionId, name: 'Journaled', status: 'active', gateReady: false }],
            cursor: 1
          }
        },
        recordedEvents: [event(2, 'mission.status_changed', { missionId, from: 'active', to: 'canceled' })]
      })

      const driven = yield* testLoop(pmMission, {
        input: { missionId },
        recordedEvents: [
          event(3, 'run.failed', {
            runId: 'build-1',
            loop: 'build',
            taskId: 'task-1',
            attempt: 1,
            step: 'implement',
            errorClass: 'AgentBackendRefusal',
            missionId
          }),
          event(4, 'mission.completed', { missionId })
        ]
      })

      yield* storeJournal(pmRun, parent.journal.activities)
      yield* storeJournal(child, driven.journal.activities)

      const actions = (yield* show(subject, owner)).actions.items.filter(item => !item.kind.includes('.'))

      expect(actions.map(item => [item.kind, item.reason, item.runId])).toEqual([
        ['retried', 'Retried once after AgentBackendRefusal in implement', child],
        ['child_stopped', 'Its Mission was canceled', pmRun],
        ['child_started', 'Mission Journaled is active', pmRun]
      ])
    })
  )

  it.live(
    'pages actions newest first across the PM Run and its Child Runs, skipping entries of an unknown version',
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const missionId = yield* missionOf('Paged')
        const subject = { kind: 'mission', id: missionId } as const
        const pm = yield* pmRunOf(subject, 400)
        const child = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId })

        const entry = (minutes: number, kind: string, v = 1) => ({
          v,
          at: at(minutes).toISOString(),
          kind,
          subject: { type: 'mission', id: missionId },
          reason: `Because ${kind}`
        })

        yield* journalAction(pm, 'child_started:1', entry(401, 'child_started'))
        yield* journalAction(child, 'retried:1', entry(403, 'retried'))
        yield* journalAction(child, 'handed_on:1', entry(405, 'handed_on'))
        yield* journalAction(child, 'future:1', entry(406, 'future', 2))

        const first = yield* show(subject, owner, { limit: 2 })

        expect(first.actions.items.map(item => [item.kind, item.reason, item.runId])).toEqual([
          ['handed_on', 'Because handed_on', child],
          ['retried', 'Because retried', child]
        ])

        const rest = yield* show(subject, owner, { limit: 2, cursor: first.actions.nextCursor ?? '' })

        expect(rest.actions).toEqual({ items: [expect.objectContaining({ kind: 'child_started', runId: pm })] })
      })
  )

  it.live('says a PM is off with no Run, and paused while its Run is', () =>
    Effect.gen(function* () {
      yield* seedOnce
      const missionId = yield* missionOf('States')
      const subject = { kind: 'mission', id: missionId } as const

      expect(yield* show(subject)).toMatchObject({ state: 'off', runId: null, actions: { items: [] } })

      const pm = yield* pmRunOf(subject, 500)

      yield* db(kitman =>
        kitman
          .update(runs)
          .set({ pausedAt: at(501) })
          .where(eq(runs.id, pm))
      )

      expect(yield* show(subject)).toMatchObject({ state: 'paused', runId: pm })
    })
  )
})
