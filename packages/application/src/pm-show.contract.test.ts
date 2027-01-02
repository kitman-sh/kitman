import { beforeAll, describe, expect, it } from '@effect/vitest'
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
  questions,
  events,
  releases,
  repoBindings,
  runJournalActivities,
  runs,
  stepAttempts,
  taskReleases,
  tasks as taskRows,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seededStateId, seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TaskCommands, TeamCommands, VisionCommands } from '@kitman/tasks/application'
import { MissionId, TeamId, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { testLoop, type RecordedEvent } from '@kitman-sh/sdk/loop'
import { eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { MissionEventsLive } from './mission-events'
import type { PmSubject } from './pm'
import type { PmAction } from './pm-show'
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

/** An agent Step attempt of the Run that reported these tokens, or none; its id. */
const attempt = (runId: string, tokens: readonly [number, number, number] | 'none') =>
  db(kitman => {
    const now = toDate(wallClockMillis())
    const attemptId = createId()

    return kitman
      .insert(stepAttempts)
      .values({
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
      .pipe(Effect.as(attemptId))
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

/** A private Team whose members are the owner and the insider, with one Task. */
const privateTeam = (key: string) =>
  db(kitman =>
    Effect.gen(function* () {
      const hiddenTeam = `${id}-${key}`
      const taskId = `${hiddenTeam}-task`
      const now = toDate(wallClockMillis())

      yield* seedTeam(kitman, { workspaceId, teamId: hiddenTeam, key })
      yield* kitman.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hiddenTeam))

      for (const person of [owner, insider])
        yield* kitman.insert(teamMembers).values({ id: createId(), teamId: hiddenTeam, userId: person, createdAt: now })

      yield* seedTask(kitman, { id: taskId, workspaceId, teamId: hiddenTeam, key, number: 1 })

      return { teamId: hiddenTeam, taskId }
    })
  )

/** Moves the Run into `teamId`, on `taskId` when given. */
const moveRun = (runId: string, teamId: string, taskId: string | null = null) =>
  db(kitman => kitman.update(runs).set({ teamId, taskId }).where(eq(runs.id, runId)))

/** A repository of `teamId`, with a Release `runId` cut there; that Release's id. */
const releasedIn = (name: string, teamId: string, runId: string) =>
  db(kitman =>
    Effect.gen(function* () {
      const repoBindingId = `${id}-${name}`
      const releaseId = `${repoBindingId}-release`
      const now = toDate(wallClockMillis())

      yield* kitman.insert(repoBindings).values({
        id: repoBindingId,
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme',
        name: repoBindingId,
        defaultTargetBranch: 'main',
        createdAt: now,
        updatedAt: now
      })
      yield* kitman.insert(releases).values({
        id: releaseId,
        workspaceId,
        teamId: null,
        repoBindingId,
        tag: '1.0.0',
        version: '1.0.0',
        prerelease: false,
        branch: 'main',
        source: 'run',
        state: 'read',
        runId,
        publishedAt: now
      })

      return { repoBindingId, releaseId }
    })
  )

/** Records an Event at `sequence` in the Workspace, of `teamId` when given. */
const recordEvent = (sequence: number, eventType: string, teamId: string | null, payload: Record<string, JsonValue>) =>
  db(kitman => {
    const eventId = `${id}-event-${sequence}`
    const digest = '0'.repeat(64)
    const now = toDate(wallClockMillis())

    return kitman.execute(
      sql`INSERT INTO ${events} (id, workspace_id, team_id, source_kind, event_type, source_json, auth_json, correlation_json, occurred_at, received_at, ordering_json, payload_schema_json, payload_json, payload_digest, dedupe_scope, dedupe_key_digest, dedupe_basis, created_at, sequence) VALUES (${eventId}, ${workspaceId}, ${teamId}, 'domain', ${eventType}, '{}', '{}', '{}', ${now}, ${now}, '{}', '{}', ${JSON.stringify(payload)}::jsonb, ${digest}, ${eventId}, ${digest}, 'payload', ${now}, ${sequence})`
    )
  })

/** The words an action from before facts reads as. */
const wordsOf = ({ fact }: PmAction) => (fact.kind === 'legacy' ? fact.text : fact.kind)

/** A Question in `runId`: a PM interruption the PM Run `by` asked or handed on, rated or not, else a work Question. */
const questionIn = (
  runId: string,
  by?: {
    readonly asked?: string
    readonly handedOn?: string
    readonly mine?: boolean
    readonly aboutMission?: string
    /** Its agent asked it from this Step attempt, so it has no kind. */
    readonly fromStep?: string
  }
) =>
  db(kitman =>
    kitman.insert(questions).values({
      id: createId(),
      workspaceId,
      runId,
      stepKey: 'scope',
      waitId: createId(),
      prompt: 'Narrow the Mission?',
      responderPolicyJson: { eligibleMemberIds: [owner], allowWorkspaceAdmins: true },
      status: 'answered',
      ...(by === undefined
        ? undefined
        : {
            ...(by.fromStep === undefined
              ? { pmKind: 'mission_scope' as const, pmRecommendation: 'Narrow', pmReason: 'Two weeks saved.' }
              : { stepAttemptId: by.fromStep }),
            askedByRunId: by.asked ?? null,
            handedOnByRunId: by.handedOn ?? null,
            pmRatedMine: by.mine ?? null,
            pmMissionId: by.aboutMission ?? null
          })
    })
  )

const actionAt = (minutes: number, kind: string, type: string, subjectId: string, reason = `Because ${kind}`) => ({
  v: 1,
  at: at(minutes).toISOString(),
  kind,
  subject: { type, id: subjectId },
  reason
})

const show = (subject: PmSubject, reader?: string, page: { readonly cursor?: string; readonly limit?: number } = {}) =>
  run(
    Effect.flatMap(ProgramRunStore, store => store.showPm({ workspaceId, subject, ...page })).pipe(
      Effect.provideService(TeamReader, reader === undefined ? undefined : { person: reader })
    )
  )

contract("a PM's state, actions and spend, against Postgres", () => {
  beforeAll(() => Effect.runPromise(Effect.asVoid(seedOnce)))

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

  it.live('shows the Loop version each PM Run and Child Run is on, and flags one behind the latest', () =>
    Effect.gen(function* () {
      yield* seedOnce
      const missionId = yield* missionOf('Versioned')
      const subject = { kind: 'mission', id: missionId } as const
      const pmRunId = yield* pmRunOf(subject, 300)
      const child = yield* runLike(pmRunId, 'pm-mission', { parentRunId: pmRunId, missionId })

      yield* db(kitman =>
        kitman
          .update(runs)
          .set({ grantedCapabilities: ['ask'] })
          .where(eq(runs.id, pmRunId))
      )

      const release = (version: string, capabilities: readonly string[] = ['ask']) =>
        Effect.gen(function* () {
          const digest = digestSha256(`${id}:pm-mission:${version}`, 'hex')

          yield* run(
            deployedLoop({
              workspaceId,
              digest,
              loopSlug: 'pm-mission',
              manifest: { id: 'pm-mission', version, capabilities: [...capabilities], checkout: 'none' },
              bundle: `pm-mission ${version}`
            })
          )

          return digest
        })

      const startedOn = yield* release('1.0.0')

      yield* db(kitman =>
        kitman.update(runs).set({ kitBundleDigest: startedOn, loopVersion: '1.0.0' }).where(eq(runs.id, child))
      )

      expect((yield* show(subject, owner)).runs).toEqual([
        { runId: pmRunId, loop: 'pm', behind: false },
        { runId: child, loop: 'pm-mission', missionId, version: '1.0.0', latestVersion: '1.0.0', behind: false }
      ])

      yield* release('1.1.0')

      expect((yield* show(subject, owner)).runs).toEqual([
        { runId: pmRunId, loop: 'pm', behind: false },
        { runId: child, loop: 'pm-mission', missionId, version: '1.0.0', latestVersion: '1.1.0', behind: true }
      ])

      yield* release('1.2.0', ['agent_work', 'ask'])

      expect((yield* show(subject, owner)).runs[1]).toEqual({
        runId: child,
        loop: 'pm-mission',
        missionId,
        version: '1.0.0',
        latestVersion: '1.2.0',
        behind: true,
        heldBack: 'it needs `agent_work`, which the PM Run was not granted; it moves once that Run does'
      })
    })
  )

  it.live(
    "counts the PM interruptions a Vision's PM Runs and their Child Runs asked or handed on across its Missions, and how many were rated the addressee's",
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const visionId = yield* visionOf('Interrupting')
        const subject = { kind: 'vision', id: visionId } as const
        const checkout = yield* missionOf('Checkout', { visionId })
        const search = yield* missionOf('Search', { visionId })
        const pmRun = yield* pmRunOf(subject, 10)
        const checkoutChild = yield* runLike(pmRun, 'pm-mission', { parentRunId: pmRun, missionId: checkout })
        const searchChild = yield* runLike(pmRun, 'pm-mission', { parentRunId: pmRun, missionId: search })
        const checkoutWork = yield* runLike(pmRun, 'build')
        const searchWork = yield* runLike(pmRun, 'build')

        yield* questionIn(pmRun, { asked: pmRun, mine: true })
        yield* questionIn(checkoutWork, { handedOn: checkoutChild, mine: false })
        yield* questionIn(searchWork, { handedOn: searchChild })
        yield* questionIn(searchWork)

        const otherVision = yield* visionOf('Elsewhere')
        const otherPm = yield* pmRunOf({ kind: 'vision', id: otherVision }, 10)

        yield* questionIn(otherPm, { asked: otherPm, mine: true })

        expect((yield* show(subject, owner)).interruptions).toEqual({ asked: 3, rated: 2, mine: 1 })
        expect((yield* show({ kind: 'mission', id: search }, owner)).interruptions).toEqual({
          asked: 1,
          rated: 0,
          mine: 0
        })
      })
  )

  it.live(
    'keeps a handed-on Question with the Vision whose PM handed it on after that PM restarted and the Mission moved, leaving out one in a Run the reader cannot read',
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const visionId = yield* visionOf('Handing on')
        const subject = { kind: 'vision', id: visionId } as const
        const missionId = yield* missionOf('Moving', { visionId })
        const first = yield* pmRunOf(subject, 10, 20)
        const child = yield* runLike(first, 'pm-mission', { parentRunId: first, missionId })
        const work = yield* runLike(first, 'build')
        const hiddenWork = yield* runLike(first, 'build')
        const hidden = yield* privateTeam('KITQ')

        yield* moveRun(hiddenWork, hidden.teamId)
        yield* questionIn(work, { handedOn: child, mine: true })
        yield* questionIn(hiddenWork, { handedOn: child, mine: true })

        yield* pmRunOf(subject, 30)

        const movedTo = yield* visionOf('Moved to')

        yield* db(kitman => kitman.update(missions).set({ visionId: movedTo }).where(eq(missions.id, missionId)))

        expect((yield* show(subject, outsider)).interruptions).toEqual({ asked: 1, rated: 1, mine: 1 })
        expect((yield* show(subject, insider)).interruptions).toEqual({ asked: 2, rated: 2, mine: 2 })
        expect((yield* show({ kind: 'vision', id: movedTo }, owner)).interruptions).toEqual({
          asked: 0,
          rated: 0,
          mine: 0
        })
      })
  )

  it.live(
    "leaves out a Question a pm-mission Child Run's agent asked from its Step about a private Mission the reader cannot see",
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const visionId = yield* visionOf('Private Step asking')
        const subject = { kind: 'vision', id: visionId } as const
        const secret = yield* missionOf('Secret Step', { visionId, privateTo: [insider] })
        const pmRun = yield* pmRunOf(subject, 10)
        const child = yield* runLike(pmRun, 'pm-mission', { parentRunId: pmRun, missionId: secret })

        yield* questionIn(pmRun, { asked: pmRun, fromStep: yield* attempt(pmRun, 'none') })
        yield* questionIn(child, { asked: child, fromStep: yield* attempt(child, 'none'), mine: true })

        expect((yield* show(subject, outsider)).interruptions).toEqual({ asked: 1, rated: 0, mine: 0 })
        expect((yield* show(subject, insider)).interruptions).toEqual({ asked: 2, rated: 1, mine: 1 })
      })
  )

  it.live(
    "leaves out an interruption the Vision's PM Run made about a private Mission the reader cannot see, asked or handed on from a Child Run that names none",
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const visionId = yield* visionOf('Private asking')
        const subject = { kind: 'vision', id: visionId } as const
        const secret = yield* missionOf('Secret', { visionId, privateTo: [insider] })
        const pmRun = yield* pmRunOf(subject, 10)
        const task = yield* releasedTask(secret, 5)
        const onTask = yield* runLike(pmRun, 'build')
        const work = yield* runLike(pmRun, 'build', { parentRunId: onTask })
        const nested = yield* runLike(pmRun, 'build', { parentRunId: work })

        yield* moveRun(onTask, teamId, task)
        yield* db(kitman =>
          kitman
            .update(runs)
            .set({ contextJson: null })
            .where(inArray(runs.id, [work, nested]))
        )

        yield* questionIn(pmRun, { asked: pmRun, mine: true, aboutMission: secret })
        yield* questionIn(nested, { handedOn: pmRun, mine: true })
        yield* questionIn(pmRun, { asked: pmRun })

        expect((yield* show(subject, outsider)).interruptions).toEqual({ asked: 1, rated: 0, mine: 0 })
        expect((yield* show(subject, insider)).interruptions).toEqual({ asked: 3, rated: 2, mine: 2 })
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

        const retried = (missionId: string, minutes: number) => ({
          v: 1,
          at: at(minutes).toISOString(),
          kind: 'retried',
          subject: { type: 'mission', id: missionId },
          reason: 'Retried once after AgentBackendRefusal in implement'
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
        yield* journalAction(openChild, 'retried:1', retried(open, 311))
        yield* journalAction(hiddenChild, 'retried:2', retried(hidden, 321))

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

  describe('actions about private work', () => {
    it.live(
      "gives a reader outside a private Team none of the PM's actions whose subject is that Team's Task, Run or Release, and a member all of them",
      () =>
        Effect.gen(function* () {
          yield* seedOnce
          const missionId = yield* missionOf('Across Teams')
          const subject = { kind: 'mission', id: missionId } as const
          const pm = yield* pmRunOf(subject, 700)
          const child = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId })
          const hidden = yield* privateTeam('HIDA')
          const build = yield* runLike(pm, 'build')
          const release = yield* runLike(pm, 'release')

          yield* moveRun(build, hidden.teamId, hidden.taskId)
          yield* moveRun(release, hidden.teamId)

          yield* journalAction(child, 'retried', actionAt(711, 'retried', 'run', build))
          yield* journalAction(child, 'handed_on', actionAt(712, 'handed_on', 'task', hidden.taskId))
          yield* journalAction(child, 'release', actionAt(713, 'release_checked', 'release', release))
          yield* journalAction(child, 'mission', actionAt(714, 'mission.status_changed', 'mission', missionId))

          const shown = (reader: string) =>
            Effect.map(show(subject, reader), view => view.actions.items.map(item => [item.kind, item.subject.id]))

          expect(yield* shown(outsider)).toEqual([['mission.status_changed', missionId]])
          expect(yield* shown(insider)).toEqual([
            ['mission.status_changed', missionId],
            ['release_checked', release],
            ['handed_on', hidden.taskId],
            ['retried', build]
          ])
        })
    )

    it.live(
      "gives a reader outside the private Team that now owns a Release's repository none of the PM's actions about that Release, though its Run is readable",
      () =>
        Effect.gen(function* () {
          yield* seedOnce
          const missionId = yield* missionOf('Moved repository')
          const subject = { kind: 'mission', id: missionId } as const
          const pm = yield* pmRunOf(subject, 800)
          const child = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId })
          const hidden = yield* privateTeam('HIDB')
          const release = yield* runLike(pm, 'release')
          yield* releasedIn('moved-repository', hidden.teamId, release)

          yield* journalAction(
            child,
            'release',
            actionAt(811, 'release_checked', 'release', release, 'Released 1.0.0; no deploys')
          )
          yield* journalAction(child, 'mission', actionAt(812, 'mission.status_changed', 'mission', missionId))

          const shown = (reader: string) =>
            Effect.map(show(subject, reader), view => view.actions.items.map(item => [item.kind, item.subject.id]))

          expect(yield* shown(outsider)).toEqual([['mission.status_changed', missionId]])
          expect(yield* shown(insider)).toEqual([
            ['mission.status_changed', missionId],
            ['release_checked', release]
          ])
        })
    )

    it.live(
      "gives a reader outside a private Team no reason that names that Team's Run, nor one that tells of the Mission's gate Task in it",
      () =>
        Effect.gen(function* () {
          yield* seedOnce
          const missionId = yield* missionOf('Named in reasons')
          const subject = { kind: 'mission', id: missionId } as const
          const pm = yield* pmRunOf(subject, 900)
          const child = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId })
          const hidden = yield* privateTeam('HIDC')
          const build = yield* runLike(pm, 'build')
          const task = yield* releasedTask(missionId, 901)

          yield* moveRun(build, hidden.teamId, hidden.taskId)
          yield* db(kitman =>
            kitman.update(missions).set({ gateTaskId: hidden.taskId }).where(eq(missions.id, missionId))
          )

          const handedOn = `Build ${build} failed again after its retry, so its Task needs diagnosis`
          const gateRefused = "Not started: The gate Task's Team has no pickup state"

          yield* journalAction(child, 'handed_on', actionAt(911, 'handed_on', 'task', task, handedOn))
          yield* journalAction(child, 'gate', actionAt(912, 'gate_not_started', 'mission', missionId, gateRefused))

          const reasons = (reader: string) => Effect.map(show(subject, reader), view => view.actions.items.map(wordsOf))

          const outside = yield* reasons(outsider)

          expect(outside.filter(reason => reason.includes(build))).toEqual([])
          expect(outside).not.toContain(gateRefused)
          expect(yield* reasons(insider)).toEqual([gateRefused, handedOn])
        })
    )

    it.live(
      "shows no reader, inside a private Team or not, an Event an older Child Run read and journaled about that Team's work",
      () =>
        Effect.gen(function* () {
          yield* seedOnce
          const missionId = yield* missionOf('Read Events')
          const subject = { kind: 'mission', id: missionId } as const
          const pm = yield* pmRunOf(subject, 1000)
          const child = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId })
          const hidden = yield* privateTeam('HIDD')
          const build = yield* runLike(pm, 'build')

          yield* moveRun(build, hidden.teamId, hidden.taskId)
          yield* recordEvent(10_001, 'run.failed', null, { runId: build, loop: 'build' })
          yield* recordEvent(10_002, 'task.state_changed', hidden.teamId, {})
          yield* recordEvent(10_003, 'mission.status_changed', null, { missionId })

          for (const [minutes, sequence, kind] of [
            [1011, 10_001, 'run.failed'],
            [1012, 10_002, 'task.state_changed'],
            [1013, 10_003, 'mission.status_changed']
          ] as const)
            yield* journalAction(
              child,
              `event:${sequence}`,
              actionAt(minutes, kind, 'mission', missionId, `Read ${kind}`)
            )

          const kinds = (reader: string) =>
            Effect.map(show(subject, reader), view => view.actions.items.map(item => item.kind))

          expect(yield* kinds(outsider)).toEqual([])
          expect(yield* kinds(insider)).toEqual([])
        })
    )

    it.live(
      "gives a reader outside a private Team none of the PM's actions about a Release Set, Release or failed Release Run that covers that Team's repository",
      () =>
        Effect.gen(function* () {
          yield* seedOnce
          const missionId = yield* missionOf('Release Sets')
          const subject = { kind: 'mission', id: missionId } as const
          const pm = yield* pmRunOf(subject, 1100)
          const child = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId })
          const hidden = yield* privateTeam('HIDE')
          const set = yield* runLike(pm, 'release-set')
          const inSet = yield* runLike(pm, 'release', { parentRunId: set })
          const cut = yield* runLike(pm, 'release')
          const failed = yield* runLike(pm, 'release')
          const { repoBindingId } = yield* releasedIn('set-repository', hidden.teamId, inSet)
          const { releaseId } = yield* releasedIn('cut-repository', hidden.teamId, cut)

          yield* db(kitman => kitman.update(runs).set({ inputJson: { repoBindingId } }).where(eq(runs.id, failed)))

          yield* journalAction(child, 'set', actionAt(1111, 'release_checked', 'release', set, 'Released 1 of 1'))
          yield* journalAction(child, 'cut', actionAt(1112, 'release_checked', 'release', releaseId))
          yield* journalAction(
            child,
            'failed',
            actionAt(1113, 'handed_on', 'release', failed, 'ReleaseFailed: it published no tag')
          )
          yield* journalAction(child, 'mission', actionAt(1114, 'mission.status_changed', 'mission', missionId))

          const shown = (reader: string) =>
            Effect.map(show(subject, reader), view => view.actions.items.map(item => item.subject.id))

          expect(yield* shown(outsider)).toEqual([missionId])
          expect(yield* shown(insider)).toEqual([missionId, failed, releaseId, set])
        })
    )

    it.live("gives a reader outside a private Team no Land the PM did not start in that Team's repository", () =>
      Effect.gen(function* () {
        yield* seedOnce
        const missionId = yield* missionOf('Refused Lands')
        const subject = { kind: 'mission', id: missionId } as const
        const pm = yield* pmRunOf(subject, 1400)
        const child = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId })
        const hidden = yield* privateTeam('HIDL')
        const cut = yield* runLike(pm, 'release')
        const hiddenRepository = (yield* releasedIn('unlanded-hidden', hidden.teamId, cut)).repoBindingId
        const openRepository = (yield* releasedIn('unlanded-open', teamId, cut)).repoBindingId

        const refused = (minutes: number, reason: string) =>
          actionAt(minutes, 'land_not_started', 'mission', missionId, reason)

        const inHidden = 'Kitman refused it: Loop "land" reads Secrets with no value: HIDDEN_TOKEN'
        const inOpen = 'Kitman refused it: Loop "land" reads Secrets with no value: OPEN_TOKEN'
        const naming = `Kitman refused it: RepoBinding "${hiddenRepository}" is not active in the Workspace`

        yield* journalAction(child, `land_not_started:start:${hiddenRepository}`, refused(1411, inHidden))
        yield* journalAction(child, `land_not_started:start:${openRepository}`, refused(1412, inOpen))
        yield* journalAction(child, 'land_not_started:7', refused(1413, naming))

        const shown = (reader: string) =>
          Effect.map(show(subject, reader), view =>
            view.actions.items.map(({ fact, reason }) => (fact.kind === 'legacy' ? fact.text : reason))
          )

        expect(yield* shown(outsider)).toEqual([inOpen])
        expect(yield* shown(insider)).toEqual([naming, inOpen, inHidden])
      })
    )

    it.live("gives a reader outside a private Team no reason that names that Team's Run inside punctuation", () =>
      Effect.gen(function* () {
        yield* seedOnce
        const missionId = yield* missionOf('Punctuated reasons')
        const subject = { kind: 'mission', id: missionId } as const
        const pm = yield* pmRunOf(subject, 1300)
        const child = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId })
        const hidden = yield* privateTeam('HIDG')
        const build = yield* runLike(pm, 'build')
        const release = yield* runLike(pm, 'release')

        yield* moveRun(build, hidden.teamId, hidden.taskId)

        const reasons = [
          `Not retried: Kitman refused its retry: Run ${build}.`,
          `Not retried: Kitman refused its retry: "${build}" is paused`,
          `Not retried: Kitman refused its retry: \`${build}\` is paused`,
          `Not retried: Kitman refused its retry: [${build}] is paused`,
          `Not retried: Kitman refused its retry: '${build}' is paused`
        ]

        for (const [index, reason] of reasons.entries())
          yield* journalAction(child, `refused:${index}`, actionAt(1311 + index, 'not_retried', 'run', release, reason))

        yield* journalAction(child, 'mission', actionAt(1320, 'mission.status_changed', 'mission', missionId))

        const shown = (reader: string) => Effect.map(show(subject, reader), view => view.actions.items.map(wordsOf))

        expect(yield* shown(outsider)).toEqual(['Because mission.status_changed'])
        expect(yield* shown(insider)).toEqual(['Because mission.status_changed', ...[...reasons].reverse()])
      })
    )
  })

  it.live(
    'reads actions as typed facts, newest first, from the journals a pm and a pm-mission testLoop run wrote',
    () =>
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

        const actions = (yield* show(subject, owner)).actions.items

        expect(actions.map(item => [item.fact, item.reason, item.runId])).toEqual([
          [expect.objectContaining({ kind: 'update_drafted', missionId, detail: 'Its Mission completed.' }), '', child],
          [expect.objectContaining({ kind: 'retried', runId: 'build-1', cause: { kind: 'failed' } }), '', child],
          [
            expect.objectContaining({ kind: 'child_stopped', missionId, cause: { kind: 'mission-canceled' } }),
            '',
            pmRun
          ],
          [expect.objectContaining({ kind: 'child_started', missionId, cause: { kind: 'mission-active' } }), '', pmRun]
        ])
      })
  )

  it.live(
    'pages actions newest first across the PM Run and its Child Runs, skipping entries of an unknown version and Events only read',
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
        yield* journalAction(child, 'event:1', entry(404, 'task.state_changed'))
        yield* journalAction(child, 'event:2', entry(407, 'task.state_changed'))

        const first = yield* show(subject, owner, { limit: 2 })

        expect(first.actions.items.map(item => [item.kind, wordsOf(item), item.runId])).toEqual([
          ['handed_on', 'Because handed_on', child],
          ['retried', 'Because retried', child]
        ])

        const rest = yield* show(subject, owner, { limit: 2, cursor: first.actions.nextCursor ?? '' })

        expect(rest.actions).toEqual({ items: [expect.objectContaining({ kind: 'child_started', runId: pm })] })
      })
  )

  it.live('reads a release to Ready as a typed fact naming its Task and both states, with no reason', () =>
    Effect.gen(function* () {
      yield* seedOnce
      const missionId = yield* missionOf('Released')
      const subject = { kind: 'mission', id: missionId } as const
      const pmRun = yield* pmRunOf(subject, 700)
      const child = yield* runLike(pmRun, 'pm-mission', { parentRunId: pmRun, missionId })
      const team = `${id}-RELD`
      const taskId = `${team}-task`
      const backlog = seededStateId(team, 'Backlog')
      const ready = seededStateId(team, 'Ready for agents')

      const done = {
        sequence: 7001,
        id: 'mission.completed:7001',
        type: 'mission.completed',
        occurredAt: at(701).toISOString(),
        correlation: { missionId },
        data: { missionId }
      }

      yield* db(kitman =>
        Effect.gen(function* () {
          yield* seedTeam(kitman, { workspaceId, teamId: team, key: 'RELD' })
          yield* seedTask(kitman, { id: taskId, workspaceId, teamId: team, key: 'RELD', number: 1, title: 'Ship it' })
        })
      )

      const driven = yield* testLoop(pmMission, {
        input: { missionId },
        hostSteps: { 'release:1': { released: [{ taskId, fromStateId: backlog, stateId: ready }] } },
        recordedEvents: [done]
      })

      yield* storeJournal(child, driven.journal.activities)

      const { items } = (yield* show(subject, owner)).actions

      expect(items.find(item => item.kind === 'released')).toMatchObject({
        reason: '',
        fact: {
          kind: 'released',
          taskId,
          fromStateId: backlog,
          toStateId: ready,
          cause: { kind: 'nothing-blocks' }
        },
        refs: [
          { id: taskId, kind: 'task', key: 'RELD-1', name: 'Ship it' },
          { id: backlog, kind: 'workflow_state', name: 'Backlog' },
          { id: ready, kind: 'workflow_state', name: 'Ready for agents' }
        ]
      })
    })
  )

  it.live('reads an action from before facts, and one of a fact it does not know, as legacy with their words', () =>
    Effect.gen(function* () {
      yield* seedOnce
      const missionId = yield* missionOf('Historical')
      const subject = { kind: 'mission', id: missionId } as const
      const pmRun = yield* pmRunOf(subject, 750)
      const reason = 'Released from Backlog to pickup state state-1: nothing blocks it'

      yield* journalAction(pmRun, 'old', actionAt(751, 'child_started', 'mission', missionId, reason))
      yield* journalAction(pmRun, 'newer', {
        ...actionAt(752, 'reordered', 'mission', missionId, 'It reordered them'),
        fact: { kind: 'reordered', missionId }
      })

      const { items } = (yield* show(subject, owner)).actions
      const refs = [{ id: missionId, kind: 'mission', name: 'Historical' }]

      expect(items.map(item => ({ fact: item.fact, reason: item.reason, refs: item.refs }))).toEqual([
        { fact: { kind: 'legacy', text: 'It reordered them' }, reason: '', refs },
        { fact: { kind: 'legacy', text: reason }, reason: '', refs }
      ])
    })
  )

  contract('to a reader outside a private Team', () => {
    it.live("gives no action whose fact names that Team's Task", () =>
      Effect.gen(function* () {
        yield* seedOnce
        const missionId = yield* missionOf('Facts of private work')
        const subject = { kind: 'mission', id: missionId } as const
        const pmRun = yield* pmRunOf(subject, 800)
        const { taskId } = yield* privateTeam('HIDFACT')

        for (const [minutes, fact] of [
          [801, { kind: 'moved', taskId, cause: { kind: 'nothing-blocks' } }],
          [802, { kind: 'not_released', missionId, cause: { kind: 'refused', detail: `Task ${taskId}, is held` } }],
          [803, { kind: 'steered' }]
        ] as const)
          yield* journalAction(pmRun, fact.kind, { ...actionAt(minutes, fact.kind, 'mission', missionId, ''), fact })

        const kinds = (reader: string) =>
          Effect.map(show(subject, reader), view => view.actions.items.map(item => item.fact.kind))

        expect(yield* kinds(outsider)).toEqual(['steered'])
        expect(yield* kinds(insider)).toEqual(['steered', 'not_released', 'moved'])
      })
    )
  })

  it.live(
    'names each active Mission no running Child Run drives, since its last one ended, and none once the PM is off',
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const visionId = yield* visionOf('Undriven')
        const subject = { kind: 'vision', id: visionId } as const
        const failed = yield* missionOf('Failed', { visionId })
        const never = yield* missionOf('Never driven', { visionId })
        const driven = yield* missionOf('Driven', { visionId })
        const paused = yield* missionOf('Paused', { visionId })
        const hidden = yield* missionOf('Hidden', { visionId, privateTo: [insider] })
        const pm = yield* pmRunOf(subject, 700)

        const drivenBy = (missionId: string, status: 'running' | 'failed', ended: number | null) =>
          Effect.gen(function* () {
            const child = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId })

            yield* db(kitman =>
              kitman
                .update(runs)
                .set({ status, completedAt: ended === null ? null : at(ended) })
                .where(eq(runs.id, child))
            )

            return child
          })

        yield* drivenBy(failed, 'failed', 710)
        yield* drivenBy(failed, 'failed', 720)
        const running = yield* drivenBy(driven, 'running', null)

        yield* db(kitman =>
          Effect.gen(function* () {
            yield* kitman
              .update(missions)
              .set({ pmChildRunId: running })
              .where(eq(missions.id, MissionId.make(driven)))
            yield* kitman
              .update(missions)
              .set({ status: 'paused' })
              .where(eq(missions.id, MissionId.make(paused)))
          })
        )

        const neverDriven = { missionId: never, name: 'Never driven', since: at(700).toISOString() }
        const lost = { missionId: failed, name: 'Failed', since: at(720).toISOString() }

        expect((yield* show(subject, outsider)).undrivenMissions).toEqual([neverDriven, lost])
        expect((yield* show(subject, insider)).undrivenMissions.map(mission => mission.missionId)).toContain(hidden)

        yield* db(kitman =>
          kitman
            .update(runs)
            .set({ pausedAt: at(730) })
            .where(eq(runs.id, running))
        )

        expect((yield* show(subject, outsider)).undrivenMissions).toEqual([
          neverDriven,
          lost,
          { missionId: driven, name: 'Driven', since: at(730).toISOString() }
        ])

        yield* run(Effect.flatMap(ProgramRunStore, store => store.stopPm({ workspaceId, subject, personId: owner })))

        expect((yield* show(subject, owner)).undrivenMissions).toEqual([])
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

  it.live(
    'lists each Question whose PM turn lapsed unanswered, with its age, newest first, but not a passed turn nor one of a Run the reader cannot see',
    () =>
      Effect.gen(function* () {
        yield* seedOnce
        const missionId = yield* missionOf('Lapsed turns')
        const subject = { kind: 'mission', id: missionId } as const
        const pm = yield* pmRunOf(subject, 600)
        const child = yield* runLike(pm, 'pm-mission', { parentRunId: pm, missionId })
        const work = yield* runLike(pm, 'build')
        const hiddenWork = yield* runLike(pm, 'build')
        const hidden = yield* privateTeam('LPS')

        yield* moveRun(hiddenWork, hidden.teamId, hidden.taskId)

        const turn = (runId: string, asked: number, lapsed: number | null) =>
          db(kitman =>
            Effect.gen(function* () {
              const questionId = createId()

              yield* kitman.insert(questions).values({
                id: questionId,
                workspaceId,
                runId,
                stepKey: `ask/${questionId}`,
                waitId: createId(),
                prompt: 'Keep the scope?',
                deferredName: `ask/${questionId}`,
                responderPolicyJson: { eligibleMemberIds: [owner], allowWorkspaceAdmins: false },
                pmTurn: 'ended',
                pmTurnRunId: child,
                pmTurnLapsedAt: lapsed === null ? null : at(lapsed),
                createdAt: at(asked),
                updatedAt: at(asked)
              })

              return questionId
            })
          )

        const older = yield* turn(work, 601, 616)
        const newer = yield* turn(work, 620, 650)

        yield* turn(work, 630, null)
        const unseen = yield* turn(hiddenWork, 640, 655)

        const lapsed = (questionId: string, asked: number, ended: number) => ({
          questionId,
          runId: work,
          askedAt: at(asked).toISOString(),
          lapsedAt: at(ended).toISOString(),
          ageSeconds: (ended - asked) * 60
        })

        expect((yield* show(subject, outsider)).lapsedTurns).toEqual([lapsed(newer, 620, 650), lapsed(older, 601, 616)])
        expect((yield* show(subject, owner)).lapsedTurns.map(turn => turn.questionId)).toEqual([unseen, newer, older])
      })
  )
})
