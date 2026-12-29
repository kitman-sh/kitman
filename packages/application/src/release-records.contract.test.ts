import { afterAll, beforeEach, describe, expect, it } from '@effect/vitest'
import { createId, LiveEventTypes } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  events,
  liveEvents,
  members,
  missions,
  organizations,
  releases,
  repoBindings,
  runs,
  taskReleases,
  tasks,
  teams,
  users,
  visions
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TaskQueries, TeamCommands, type Notifications } from '@kitman/tasks/application'
import { UserId, type Actor, type Task, type TeamId } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Schedule from 'effect/Schedule'
import * as ChangeRequestTasks from './change-request-tasks'
import { KitmanDb, KitmanDbLive, type KitmanDbValue } from './db'
import { ApplicationError } from './errors'
import {
  applyReleasedMilestones,
  listReleases,
  readPendingReleases,
  recordReleaseIn,
  releaseDetail,
  ReleaseHistories,
  type ReleaseFacts,
  type ReleaseHistory
} from './release-records'
import { announceDelivery } from './task-delivery'
import { TaskEventAdmissionLive } from './task-events'
import { settleTaskReleasesIn } from './task-releases'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const client = scratchDatabase('release-records')

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

/**
 * A forge whose history is one line on `main`, c1 to c9 with v1.0.0 at c2, v1.1.0-rc.1 at c5 and v1.1.0 at c7, and a
 * `side` branch from c3 whose commits s1 and s2 never reach `main`, with v1.0.1 to v1.0.12 at s1 as a maintenance line.
 */
const line = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9']

const tags = [
  { name: 'v1.0.0', commit: 'c2' },
  { name: 'v1.1.0-rc.1', commit: 'c5' },
  { name: 'v1.1.0', commit: 'c7' },
  { name: 'v9.0.0', commit: 's2' },
  // Not semver, as a zero-padded month or a digit in the prefix is not.
  ...['2027.01', 'k8s-v1.2'].flatMap(minor =>
    ['c2', 'c4', 'c6', 'c9'].map((commit, patch) => ({ name: `${minor}.${patch}`, commit }))
  ),
  ...Array.from({ length: 12 }, (_, index) => ({ name: `v1.0.${index + 1}`, commit: 's1' }))
]

const ancestry = (ref: string): readonly string[] => {
  const head = tags.find(tag => tag.name === ref)?.commit ?? ref

  return head.startsWith('s')
    ? [...line.slice(0, 3), ...['s1', 's2'].slice(0, Number(head.slice(1)))]
    : line.slice(0, line.indexOf(head) + 1)
}

/** How the forge answers for its commits: in full, refusing, or only some of them. */
let commitsAnswer: 'full' | 'refused' | 'partial' = 'full'

/** Runs once while the next tag search is under way. */
let duringTagSearch: Effect.Effect<void> | undefined

const history: ReleaseHistory = {
  tags: () =>
    Effect.suspend(() => {
      const during = duringTagSearch ?? Effect.void
      duringTagSearch = undefined

      return Effect.as(during, tags)
    }),
  resolve: ref => Effect.succeed(tags.find(tag => tag.name === ref)?.commit ?? null),
  reaches: (head, ancestor) => Effect.succeed(ancestry(head).includes(ancestor)),
  commits: (base, head) =>
    commitsAnswer === 'refused'
      ? Effect.fail(new ApplicationError('forge_refused', 'The forge refused'))
      : Effect.succeed({
          commits: ancestry(head).filter(commit => base === undefined || !ancestry(base).includes(commit)),
          complete: commitsAnswer === 'full'
        })
}

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    database,
    NotificationsPgLive,
    TasksLive.pipe(Layer.provide(admission)),
    Layer.succeed(ReleaseHistories)({ of: () => Effect.succeed(history) })
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(signal => runtime.runPromise(effect, { signal }))

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const workspaceId = `release-records-${createId()}`
  const ada = UserId.make(`${workspaceId}-ada`)
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
  yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

  const actor: Actor = { type: 'human', id: ada }
  const teams = yield* TeamCommands
  const team = yield* teams.createFirstTeam({ workspaceId, name: 'Platform', member: ada, actor })
  const hidden = yield* teams.create({ workspaceId, name: 'Secret', creator: ada, actor })
  const repoBindingId = `${workspaceId}-repo`

  yield* db.insert(repoBindings).values({
    id: repoBindingId,
    workspaceId,
    teamId: team.id,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'acme',
    name: 'platform',
    defaultTargetBranch: 'main',
    createdAt: now,
    updatedAt: now
  })

  const newTask = (title: string, teamId: TeamId = team.id) =>
    Effect.flatMap(TaskCommands, commands =>
      commands.create({ workspaceId, teamId, title, origin: { kind: 'manual' }, actor })
    )

  /** A ChangeRequest that merged into `target` as `mergeRevision`, linked to `named`. */
  const merged = (
    title: string,
    mergeRevision: string | null,
    named: readonly Task[],
    {
      target = 'main',
      teamId = team.id,
      repository = repoBindingId,
      status = 'merged'
    }: {
      readonly target?: string
      readonly teamId?: string
      readonly repository?: string
      readonly status?: 'merged' | 'open' | 'closed'
    } = {}
  ) =>
    Effect.gen(function* () {
      const changeRequestId = createId()

      yield* db.insert(changeRequests).values({
        id: changeRequestId,
        workspaceId,
        teamId,
        repoBindingId: repository,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme',
        repositoryName: 'platform',
        providerRepositoryId: 'acme/platform',
        url: `https://gitlab.com/acme/platform/-/merge_requests/${changeRequestId}`,
        externalId: changeRequestId,
        title,
        sourceBranch: title,
        targetBranch: target,
        status,
        mergeRevision,
        lastObservedAt: now,
        createdByActorType: 'agent',
        createdByActorId: 'run:build',
        createdAt: now,
        updatedAt: now
      })

      for (const task of named)
        yield* db.transaction(tx =>
          ChangeRequestTasks.linkBySignal(tx, {
            changeRequestId,
            teamId,
            taskId: task.id,
            workspaceId,
            actor: { type: 'human', id: 'provider:gitlab' }
          })
        )

      return changeRequestId
    })

  const bind = (name: string, teamId: string) =>
    Effect.gen(function* () {
      const bindingId = `${workspaceId}-${name}`

      yield* db.insert(repoBindings).values({
        id: bindingId,
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme',
        name,
        defaultTargetBranch: 'main',
        createdAt: now,
        updatedAt: now
      })

      return bindingId
    })

  return { workspaceId, ada, actor, team, hidden, repoBindingId, newTask, merged, bind }
})

/** Leaves nothing an earlier test recorded for `readPendingReleases`, which reads every Workspace's Releases. */
const leaveNonePending = Effect.flatMap(KitmanDb, db =>
  db.update(releases).set({ state: 'unreadable' }).where(eq(releases.state, 'pending'))
)

let seeded: Effect.Success<typeof seed> | undefined

/** The running test's own Workspace. */
const setUp = Effect.suspend(() =>
  seeded === undefined ? Effect.die('no Workspace was seeded') : Effect.succeed(seeded)
)

contract('Release records', () => {
  // In a hook, as a test's timeout is too short for the first one's database under full-suite load.
  beforeEach(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        commitsAnswer = 'full'
        duringTagSearch = undefined
        yield* leaveNonePending
        seeded = yield* seed
      })
    )
  )
  afterAll(() => runtime.dispose())

  const record = (facts: Omit<Parameters<typeof recordReleaseIn>[1], 'workspaceId' | 'repoBindingId'>) =>
    Effect.gen(function* () {
      const { workspaceId, repoBindingId } = yield* setUp

      return yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx => recordReleaseIn(tx, { workspaceId, repoBindingId, ...facts }))
        )
      )
    })

  const publishedEvents = (tag: string) =>
    Effect.flatMap(setUp, ({ workspaceId }) =>
      run(
        Effect.flatMap(KitmanDb, db =>
          db
            .select({ data: events.payloadJson })
            .from(events)
            .where(and(eq(events.workspaceId, workspaceId), eq(events.eventType, 'release.published')))
        )
      )
    ).pipe(
      Effect.map(rows => rows.map(row => row.data).filter(data => RuntimeType.isJsonObject(data) && data.tag === tag))
    )

  it.effect('contains the ChangeRequests merged as commits since the previous full version, with their Tasks', () =>
    Effect.gen(function* () {
      const { workspaceId, team, hidden, merged, newTask } = yield* setUp
      const reader = { workspaceId, hiddenTeamIds: new Set([hidden.id]) }

      const [squashedTask, mergedTask, secretTask] = yield* run(
        Effect.all([newTask('Squashed'), newTask('Merge commit'), newTask('Secret', hidden.id)])
      )

      // c3 a squash, c4 a merge commit, c6 the last commit a rebase replayed; c1 shipped in v1.0.0, s1 merged elsewhere.
      const squash = yield* run(merged('squash', 'c3', [squashedTask, secretTask]))
      const mergeCommit = yield* run(merged('merge-commit', 'c4', [mergedTask]))
      const rebase = yield* run(merged('rebase', 'c6', []))
      yield* run(merged('earlier', 'c1', []))
      yield* run(merged('side', 's1', [], { target: 'side' }))
      const secret = yield* run(merged('secret', 'c6x', [], { teamId: hidden.id }))

      const release = yield* record({
        teamId: team.id,
        tag: 'v1.1.0',
        revision: 'c7',
        branch: 'main',
        previousTag: 'v1.0.0',
        notes: 'Notes\n\n<!-- kitman-effect:abc -->',
        publishedAt: toDate(wallClockMillis())
      })

      expect(release).toMatchObject({ notes: 'Notes', state: 'pending', prerelease: false, source: 'forge' })
      yield* run(readPendingReleases)

      const detail = yield* run(Effect.flatMap(KitmanDb, db => releaseDetail(db, reader, release?.id ?? '')))

      expect(detail).toMatchObject({ tag: 'v1.1.0', version: '1.1.0', state: 'read', previousTag: 'v1.0.0' })
      expect(detail?.changeRequests.map(item => item.id).sort()).toEqual([squash, mergeCommit, rebase].sort())
      expect(detail?.changeRequests.map(item => item.id)).not.toContain(secret)
      expect(detail?.changeRequests.find(item => item.id === squash)?.tasks).toEqual([
        { id: squashedTask.id, key: squashedTask.key, title: 'Squashed' }
      ])
      expect(detail?.changeRequests.find(item => item.id === mergeCommit)?.tasks.map(task => task.id)).toEqual([
        mergedTask.id
      ])
      expect(yield* publishedEvents('v1.1.0')).toEqual([
        {
          releaseId: release?.id,
          repoBindingId: release?.repoBindingId,
          repository: 'acme/platform',
          tag: 'v1.1.0',
          version: '1.1.0',
          prerelease: false,
          revision: 'c7',
          branch: 'main',
          previousTag: 'v1.0.0'
        }
      ])
    })
  )

  it.effect('reads a forge release with no Run, finding its revision and previous full version from the tags', () =>
    Effect.gen(function* () {
      const { workspaceId, team } = yield* setUp
      const reader = { workspaceId, hiddenTeamIds: new Set<string>() }

      const release = yield* record({
        teamId: team.id,
        tag: 'v1.1.0-rc.1',
        notes: '',
        publishedAt: toDate(wallClockMillis())
      })

      expect(release).toMatchObject({ prerelease: true, revision: null, previousKnown: false, runId: null })
      // Nothing is announced before its revision and previous version are known.
      expect(yield* publishedEvents('v1.1.0-rc.1')).toEqual([])

      yield* run(readPendingReleases)
      yield* run(readPendingReleases)

      const detail = yield* run(Effect.flatMap(KitmanDb, db => releaseDetail(db, reader, release?.id ?? '')))

      // v9.0.0 and the twelve v1.0.x on a side branch the revision does not reach are higher, so none is its previous version.
      expect(detail).toMatchObject({ revision: 'c5', previousTag: 'v1.0.0', state: 'read', source: 'forge' })
      expect(yield* publishedEvents('v1.1.0-rc.1')).toEqual([
        expect.objectContaining({ revision: 'c5', previousTag: 'v1.0.0', prerelease: true, branch: null })
      ])
    })
  )

  it.effect('a prerelease lists what it adds to the previous prerelease of its version', () =>
    Effect.gen(function* () {
      const { workspaceId, team, merged } = yield* setUp
      const reader = { workspaceId, hiddenTeamIds: new Set<string>() }
      const later = yield* run(merged('after-rc1', 'c8', []))

      const rc2 = yield* record({
        teamId: team.id,
        tag: 'v1.2.0-rc.1',
        revision: 'c8',
        previousTag: 'v1.1.0',
        notes: '',
        publishedAt: toDate(wallClockMillis())
      })

      const rc3 = yield* record({
        teamId: team.id,
        tag: 'v1.2.0-rc.2',
        revision: 'c9',
        previousTag: 'v1.1.0',
        notes: '',
        publishedAt: toDate(wallClockMillis())
      })

      const added = yield* run(merged('after-rc2', 'c9', []))
      yield* run(readPendingReleases)

      const detail = yield* run(Effect.flatMap(KitmanDb, db => releaseDetail(db, reader, rc3?.id ?? '')))

      expect(rc2?.prerelease).toBe(true)
      expect(detail?.changeRequests.map(item => item.id).sort()).toEqual([later, added].sort())
      expect(detail).toMatchObject({ previousPrerelease: 'v1.2.0-rc.1', sincePrerelease: [added] })
    })
  )

  it.effect('a later record of a tag fills in what the first lacked, and the Release is announced once', () =>
    Effect.gen(function* () {
      const { workspaceId, team, hidden } = yield* setUp
      const publishedAt = toDate(wallClockMillis())

      yield* record({ teamId: team.id, tag: 'v1.1.0', notes: '', publishedAt })
      yield* record({ teamId: team.id, tag: 'v2.0.0', notes: 'From the forge', publishedAt })

      const taken = yield* record({
        teamId: team.id,
        tag: 'v2.0.0',
        revision: 'c9',
        branch: 'main',
        previousTag: 'v1.1.0',
        title: 'Release 2.0.0',
        notes: 'Again',
        publishedAt
      })

      expect(taken).toMatchObject({ revision: 'c9', previousTag: 'v1.1.0', source: 'forge', notes: 'From the forge' })
      yield* record({ teamId: team.id, tag: 'v2.0.0', revision: 'c9', previousTag: 'v1.1.0', notes: '', publishedAt })
      expect(yield* publishedEvents('v2.0.0')).toHaveLength(1)

      const listed = yield* run(
        Effect.flatMap(KitmanDb, db => listReleases(db, { workspaceId, hiddenTeamIds: new Set([hidden.id]) }))
      )

      expect(listed.items.map(item => item.tag)).toEqual(expect.arrayContaining(['v2.0.0', 'v1.1.0']))

      const tagged = yield* run(
        Effect.flatMap(KitmanDb, db => listReleases(db, { workspaceId, hiddenTeamIds: new Set() }, { tag: 'v1.1.0' }))
      )

      expect(tagged.items.map(item => item.tag)).toEqual(['v1.1.0'])

      const secret = yield* record({ teamId: hidden.id, tag: 'v0.0.1-secret', notes: '', publishedAt })
      const hiddenFrom = { workspaceId, hiddenTeamIds: new Set([hidden.id]) }

      expect(
        yield* run(Effect.flatMap(KitmanDb, db => releaseDetail(db, hiddenFrom, secret?.id ?? '')))
      ).toBeUndefined()
      expect(
        (yield* run(Effect.flatMap(KitmanDb, db => listReleases(db, hiddenFrom)))).items.map(item => item.tag)
      ).not.toContain('v0.0.1-secret')
    })
  )

  /** Lets the next read ask `tag`'s Release at once, as the one that fails for good. */
  const lastTry = (tag: string) =>
    Effect.flatMap(setUp, ({ repoBindingId }) =>
      run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(releases)
            .set({ readFailures: 7, readAskedAt: null })
            .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.tag, tag)))
        )
      )
    )

  const detailOf = (releaseId: string | undefined, hiddenTeamIds: ReadonlySet<string> = new Set()) =>
    Effect.flatMap(setUp, ({ workspaceId }) =>
      run(Effect.flatMap(KitmanDb, db => releaseDetail(db, { workspaceId, hiddenTeamIds }, releaseId ?? '')))
    )

  /** The Workspace's announcements that its Tasks' deliveries changed, each by the keys it has read again. */
  const deliveriesAnnounced = Effect.flatMap(setUp, ({ workspaceId }) =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select({ keys: liveEvents.invalidationKeys })
          .from(liveEvents)
          .where(and(eq(liveEvents.workspaceId, workspaceId), eq(liveEvents.type, LiveEventTypes.TaskDeliveryChanged)))
      )
    )
  )

  it.effect('has Tasks read again as a Release is recorded, read, or left unreadable', () =>
    Effect.gen(function* () {
      const { workspaceId, team } = yield* setUp
      const before = (yield* deliveriesAnnounced).length
      const facts = { teamId: team.id, tag: 'v6.0.0', revision: 'c9', previousTag: 'v1.1.0', notes: '' }
      const publishedAt = toDate(wallClockMillis())

      yield* record({ ...facts, publishedAt })
      yield* record({ ...facts, publishedAt })
      expect((yield* deliveriesAnnounced).slice(before)).toEqual([{ keys: [`workspace:${workspaceId}`] }])

      yield* run(readPendingReleases)
      expect(yield* deliveriesAnnounced).toHaveLength(before + 2)

      // The forge's record gives the link a Run's had none of.
      yield* record({ ...facts, url: 'https://gitlab.com/acme/platform/-/releases/v6.0.0', publishedAt })
      expect(yield* deliveriesAnnounced).toHaveLength(before + 3)

      commitsAnswer = 'partial'
      yield* record({ ...facts, tag: 'v6.0.1', publishedAt })
      yield* run(readPendingReleases)
      commitsAnswer = 'full'

      expect(yield* deliveriesAnnounced).toHaveLength(before + 5)
    })
  )

  it.effect('announces a Release once its previous version is read, while the forge still refuses its commits', () =>
    Effect.gen(function* () {
      const { team } = yield* setUp
      commitsAnswer = 'refused'
      const before = (yield* deliveriesAnnounced).length

      const release = yield* record({
        teamId: team.id,
        tag: 'v3.0.0',
        revision: 'c9',
        notes: '',
        publishedAt: toDate(wallClockMillis())
      })

      yield* run(readPendingReleases)
      // Recorded, then starting after a version Kitman may never have recorded.
      expect(yield* deliveriesAnnounced).toHaveLength(before + 2)

      expect(yield* detailOf(release?.id)).toMatchObject({ state: 'pending', previousTag: 'v1.1.0' })
      expect(yield* publishedEvents('v3.0.0')).toEqual([
        expect.objectContaining({ revision: 'c9', previousTag: 'v1.1.0' })
      ])

      yield* lastTry('v3.0.0')
      yield* run(readPendingReleases)
      commitsAnswer = 'full'

      expect(yield* detailOf(release?.id)).toMatchObject({ state: 'unreadable', changeRequests: [] })
      expect(yield* publishedEvents('v3.0.0')).toHaveLength(1)
    })
  )

  it.effect('announces a Release it can never read with what it knows', () =>
    Effect.gen(function* () {
      const { team } = yield* setUp

      // The forge names no commit for the tag, as when it was deleted.
      const release = yield* record({
        teamId: team.id,
        tag: 'v4.0.0',
        notes: '',
        publishedAt: toDate(wallClockMillis())
      })

      yield* run(readPendingReleases)
      expect(yield* publishedEvents('v4.0.0')).toEqual([])

      yield* lastTry('v4.0.0')
      yield* run(readPendingReleases)

      expect(yield* detailOf(release?.id)).toMatchObject({ state: 'unreadable' })
      expect(yield* publishedEvents('v4.0.0')).toEqual([
        expect.objectContaining({ tag: 'v4.0.0', revision: null, previousTag: null })
      ])
    })
  )

  it.effect('leaves a Release unreadable, with no contents, when the forge lists only some of its commits', () =>
    Effect.gen(function* () {
      const { team, merged } = yield* setUp
      yield* run(merged('partial', 'c9', []))
      commitsAnswer = 'partial'

      const release = yield* record({
        teamId: team.id,
        tag: 'v5.0.0',
        revision: 'c9',
        previousTag: 'v1.1.0',
        notes: '',
        publishedAt: toDate(wallClockMillis())
      })

      yield* run(readPendingReleases)
      commitsAnswer = 'full'

      expect(yield* detailOf(release?.id)).toMatchObject({ state: 'unreadable', changeRequests: [] })
      expect(yield* publishedEvents('v5.0.0')).toHaveLength(1)
    })
  )

  it.effect("keeps the previous version a Run's record settled while the forge's tags were read", () =>
    Effect.gen(function* () {
      const { team } = yield* setUp
      const publishedAt = toDate(wallClockMillis())
      const release = yield* record({ teamId: team.id, tag: 'v7.0.0', revision: 'c9', notes: '', publishedAt })

      duringTagSearch = Effect.asVoid(
        record({ teamId: team.id, tag: 'v7.0.0', revision: 'c9', previousTag: 'v1.0.0', notes: '', publishedAt })
      )
      yield* run(readPendingReleases)

      expect(yield* detailOf(release?.id)).toMatchObject({ previousTag: 'v1.0.0', state: 'read' })
      expect(yield* publishedEvents('v7.0.0')).toEqual([expect.objectContaining({ previousTag: 'v1.0.0' })])
    })
  )

  const newRun = Effect.gen(function* () {
    const { workspaceId } = yield* setUp
    const runId = `${workspaceId}-${createId()}`

    yield* run(
      Effect.flatMap(KitmanDb, db =>
        db.insert(runs).values({
          id: runId,
          workspaceId,
          loopId: 'release',
          // SAFETY: nothing here reads the Run's trigger.
          triggerJson: {} as never,
          // SAFETY: nor its state.
          stateJson: {} as never,
          status: 'running',
          resourceVersion: 1,
          claimable: false
        })
      )
    )

    return runId
  })

  it.effect("a Run's record of a tag its webhook recorded first takes it over", () =>
    Effect.gen(function* () {
      const { team, hidden } = yield* setUp
      const publishedAt = toDate(wallClockMillis())
      const runId = yield* newRun

      yield* record({ teamId: hidden.id, tag: 'v6.2.0', title: 'From the forge', notes: 'Forge', publishedAt })
      const before = (yield* deliveriesAnnounced).length

      const taken = yield* record({
        teamId: team.id,
        tag: 'v6.2.0',
        revision: 'c9',
        previousTag: 'v1.1.0',
        prerelease: true,
        title: 'Release 6.0.0',
        notes: 'From the Run',
        runId,
        publishedAt
      })

      expect(taken).toMatchObject({
        runId,
        source: 'run',
        teamId: team.id,
        notes: 'From the Run',
        title: 'Release 6.0.0',
        prerelease: true
      })
      expect(yield* deliveriesAnnounced).toHaveLength(before + 1)
    })
  )

  it.effect("a prerelease's previous prerelease is one the reader may see", () =>
    Effect.gen(function* () {
      const { team, hidden } = yield* setUp
      const publishedAt = toDate(wallClockMillis())
      const facts = { revision: 'c9', previousTag: 'v1.1.0', notes: '', publishedAt }

      yield* record({ ...facts, teamId: team.id, tag: 'v7.0.0-rc.1' })
      yield* record({ ...facts, teamId: hidden.id, tag: 'v7.0.0-rc.2' })
      const rc3 = yield* record({ ...facts, teamId: team.id, tag: 'v7.0.0-rc.3' })

      expect(yield* detailOf(rc3?.id, new Set([hidden.id]))).toMatchObject({ previousPrerelease: 'v7.0.0-rc.1' })
      expect(yield* detailOf(rc3?.id)).toMatchObject({ previousPrerelease: 'v7.0.0-rc.2' })
    })
  )

  describe('released', () => {
    const releasing = Effect.gen(function* () {
      const { workspaceId, ada, actor } = yield* setUp
      const teams = yield* TeamCommands
      const created = yield* teams.create({ workspaceId, name: `Shipping ${createId()}`, creator: ada, actor })

      const withState = yield* teams.addState({
        workspaceId,
        teamId: created.id,
        actor,
        name: 'Released',
        category: 'completed',
        color: '#6366f1'
      })

      const released = withState.states.find(state => state.name === 'Released')?.id

      if (released === undefined) return yield* Effect.die('no Released state')

      yield* teams.setMilestoneMapping({
        workspaceId,
        teamId: created.id,
        actor,
        milestoneMapping: { ...created.milestoneMapping, released }
      })

      return withState
    })

    const pass = run(Effect.andThen(readPendingReleases, applyReleasedMilestones))

    const write = <A, E>(effect: (db: KitmanDbValue) => Effect.Effect<A, E, Notifications>) =>
      run(Effect.flatMap(KitmanDb, effect))

    /** A Task of a Team that maps `released`, with a ChangeRequest in a repository of its own. */
    const shipping = (name: string, mergeRevision: string | null = 'c3') =>
      Effect.gen(function* () {
        const { newTask, merged, bind } = yield* setUp
        const team = yield* run(releasing)
        const repository = yield* run(bind(name, team.id))
        const task = yield* run(newTask(name, team.id))

        const mergedIn = (revision: string | null, named: readonly Task[], status?: 'merged' | 'open' | 'closed') =>
          run(
            merged(`${name}-${createId()}`, revision, named, {
              teamId: team.id,
              repository,
              ...(status === undefined ? undefined : { status })
            })
          )

        return { team, repository, task, mergedIn, changeRequestId: yield* mergedIn(mergeRevision, [task]) }
      })

    const link = (changeRequestId: string, teamId: string, task: Task) =>
      Effect.flatMap(setUp, ({ actor }) =>
        write(db =>
          db.transaction(tx =>
            ChangeRequestTasks.linkByHand(tx, {
              changeRequestId,
              teamId,
              taskId: task.id,
              workspaceId: task.workspaceId,
              actor: { type: 'human', id: actor.id }
            })
          )
        )
      )

    const unlink = (changeRequestId: string, task: Task) =>
      write(db => db.transaction(tx => ChangeRequestTasks.unlink(tx, changeRequestId, task.id)))

    const recordIn = (
      repoBindingId: string,
      tag: string,
      revision: string,
      facts: Partial<Pick<ReleaseFacts, 'previousTag' | 'prerelease' | 'runId' | 'publishedAt'>> = {}
    ) =>
      Effect.flatMap(setUp, ({ workspaceId }) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              recordReleaseIn(tx, {
                workspaceId,
                teamId: null,
                repoBindingId,
                tag,
                revision,
                previousTag: 'v1.0.0',
                notes: '',
                publishedAt: toDate(wallClockMillis()),
                ...facts
              })
            )
          )
        )
      )

    const stateOf = (task: Task) =>
      run(
        Effect.flatMap(TaskQueries, queries =>
          Effect.map(queries.get({ workspaceId: task.workspaceId, ref: task.id }), found => found.state.name)
        )
      )

    const releaseCauses = (task: Task, reader?: TeamReaderValue) =>
      run(
        Effect.flatMap(TaskQueries, queries =>
          Effect.map(queries.history({ workspaceId: task.workspaceId, taskId: task.id }), history =>
            history.items.flatMap(({ cause }) => (cause.kind === 'release' ? [cause] : []))
          )
        ).pipe(Effect.provideService(TeamReader, reader))
      )

    it.effect('a full Release with every merged ChangeRequest of a Task moves it to the state its Team maps', () =>
      Effect.gen(function* () {
        const { newTask, merged, bind } = yield* setUp
        const team = yield* run(releasing)
        const [api, web] = yield* run(Effect.all([bind('api', team.id), bind('web', team.id)]))
        const [single, spanning] = yield* run(Effect.all([newTask('Single', team.id), newTask('Spanning', team.id)]))

        yield* run(merged('single', 'c3', [single], { teamId: team.id, repository: api }))
        yield* run(merged('spanning-api', 'c4', [spanning], { teamId: team.id, repository: api }))
        yield* run(merged('spanning-web', 'c3', [spanning], { teamId: team.id, repository: web }))

        const candidate = yield* recordIn(api, 'v1.1.0-rc.1', 'c5')
        yield* pass

        expect(yield* detailOf(candidate?.id)).toMatchObject({ state: 'read', prerelease: true })
        expect(yield* stateOf(single)).toBe('Backlog')

        // Its api ChangeRequest is only in a prerelease.
        yield* recordIn(web, 'v1.1.0', 'c5')
        yield* pass
        expect(yield* stateOf(spanning)).toBe('Backlog')

        const apiRelease = yield* recordIn(api, 'v1.1.0', 'c5')
        yield* pass

        const cause = {
          kind: 'release',
          releaseId: apiRelease?.id,
          release: { repository: 'acme/api', tag: 'v1.1.0' },
          milestone: 'released'
        }

        for (const task of [single, spanning]) {
          expect(yield* stateOf(task)).toBe('Released')
          expect(yield* releaseCauses(task)).toEqual([cause])
        }
      })
    )

    it.effect('a merge revision recorded after the Release was read moves the Task', () =>
      Effect.gen(function* () {
        const { repository, task, changeRequestId } = yield* shipping('late-revision', null)

        yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* pass
        expect(yield* stateOf(task)).toBe('Backlog')

        yield* write(db =>
          db.update(changeRequests).set({ mergeRevision: 'c3' }).where(eq(changeRequests.id, changeRequestId))
        )
        yield* pass
        expect(yield* stateOf(task)).toBe('Released')
      })
    )

    it.effect('a link made, or the one holding a Task back removed, after the Release was read moves the Task', () =>
      Effect.gen(function* () {
        const { newTask } = yield* setUp
        const { team, repository, task: held, mergedIn, changeRequestId } = yield* shipping('late-link')
        const unreleased = yield* mergedIn('c8', [held])
        const unlinked = yield* run(newTask('Unlinked', team.id))

        yield* link(changeRequestId, team.id, unlinked)
        yield* unlink(changeRequestId, unlinked)
        yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* pass
        expect(yield* stateOf(held)).toBe('Backlog')
        expect(yield* stateOf(unlinked)).toBe('Backlog')

        yield* unlink(unreleased, held)
        yield* link(changeRequestId, team.id, unlinked)
        yield* pass
        expect(yield* stateOf(held)).toBe('Released')
        expect(yield* stateOf(unlinked)).toBe('Released')
      })
    )

    it.effect('a prerelease its Run records as a full Release after it was read moves the Task', () =>
      Effect.gen(function* () {
        const { repository, task } = yield* shipping('promoted')
        const release = yield* recordIn(repository, 'v1.1.0-rc.1', 'c5')

        yield* pass
        expect(yield* stateOf(task)).toBe('Backlog')

        yield* write(db =>
          db
            .update(releases)
            .set({ prerelease: false })
            .where(eq(releases.id, release?.id ?? ''))
        )
        yield* pass
        expect(yield* stateOf(task)).toBe('Released')
      })
    )

    it.effect('a full Release contains what a prerelease of a full version’s tag listed before it', () =>
      Effect.gen(function* () {
        const { bind, newTask, merged } = yield* setUp
        const team = yield* run(releasing)
        const repository = yield* run(bind('flagged', team.id))
        const named = yield* run(bind('flagged-run', team.id))

        for (const [repoBindingId, previousTag] of [
          [repository, undefined],
          [named, 'v1.1.0']
        ] as const) {
          const task = yield* run(newTask('Flagged', team.id))

          yield* run(merged(`flagged-${repoBindingId}`, 'c3', [task], { teamId: team.id, repository: repoBindingId }))
          yield* recordIn(repoBindingId, 'v1.1.0', 'c7', { previousTag: undefined, prerelease: true })
          yield* pass
          expect(yield* stateOf(task)).toBe('Backlog')

          const release = yield* recordIn(repoBindingId, 'v2.0.0', 'c9', { previousTag })
          yield* pass

          expect(yield* detailOf(release?.id)).toMatchObject({ state: 'read', previousTag: 'v1.0.0' })
          expect(yield* stateOf(task)).toBe('Released')
        }
      })
    )

    it.effect('a full Release starts after the full version the prereleases it names follow, whatever their tags', () =>
      Effect.gen(function* () {
        const { bind, merged, team } = yield* setUp

        for (const minor of ['2027.01', 'k8s-v1.2']) {
          const repository = yield* run(bind(`followed-${minor}`, team.id))
          const before = yield* run(merged('before', 'c1', [], { repository }))
          const first = yield* run(merged('first', 'c3', [], { repository }))
          const second = yield* run(merged('second', 'c5', [], { repository }))
          const last = yield* run(merged('last', 'c8', [], { repository }))

          const listed = (releaseId: string | undefined) =>
            Effect.map(detailOf(releaseId), detail => detail?.changeRequests.map(item => item.id).sort())

          const full = yield* recordIn(repository, `${minor}.0`, 'c2', { previousTag: null })

          yield* recordIn(repository, `${minor}.1`, 'c4', { previousTag: `${minor}.0`, prerelease: true })

          const prerelease = yield* recordIn(repository, `${minor}.2`, 'c6', {
            previousTag: `${minor}.1`,
            prerelease: true
          })

          const release = yield* recordIn(repository, `${minor}.3`, 'c9', { previousTag: `${minor}.2` })

          expect(release).toMatchObject({ previousTag: `${minor}.0`, previousKnown: true })
          yield* pass

          expect(yield* listed(full?.id)).toEqual([before])
          expect(yield* listed(prerelease?.id)).toEqual([second])
          expect(yield* listed(release?.id)).toEqual([first, second, last].sort())
          expect(yield* publishedEvents(`${minor}.3`)).toEqual([
            expect.objectContaining({ previousTag: `${minor}.0`, prerelease: false })
          ])
        }
      })
    )

    it.effect('a full Release whose named prereleases follow none contains the whole history', () =>
      Effect.gen(function* () {
        const { bind, team } = yield* setUp
        const repository = yield* run(bind('follows-none', team.id))

        yield* recordIn(repository, '2027.01.1', 'c4', { previousTag: null, prerelease: true })

        expect(yield* recordIn(repository, '2027.01.2', 'c6', { previousTag: '2027.01.1' })).toMatchObject({
          previousTag: null,
          previousKnown: true
        })
      })
    )

    it.effect('prereleases that name each other leave what a full Release starts after to the forge', () =>
      Effect.gen(function* () {
        const { bind, team } = yield* setUp
        const repository = yield* run(bind('circular', team.id))

        yield* recordIn(repository, 'v1.0.11', 's1', { previousTag: 'v1.1.0', prerelease: true })
        yield* recordIn(repository, 'v1.1.0', 'c7', { previousTag: 'v1.0.11', prerelease: true })

        const release = yield* recordIn(repository, 'v2.0.0', 'c9', { previousTag: 'v1.1.0' })
        yield* pass

        expect(yield* detailOf(release?.id)).toMatchObject({ state: 'read', previousTag: 'v1.0.0' })
      })
    )

    it.effect('a prerelease of a full version’s tag starts after the one before it', () =>
      Effect.gen(function* () {
        const { bind, merged, team } = yield* setUp
        const repository = yield* run(bind('all-flagged', team.id))
        const flagged = { previousTag: undefined, prerelease: true }

        yield* run(merged('flagged-earlier', 'c6', [], { repository }))
        const added = yield* run(merged('flagged-added', 'c8', [], { repository }))

        yield* recordIn(repository, 'v1.0.0', 'c2', flagged)
        yield* recordIn(repository, 'v1.1.0', 'c7', flagged)
        const found = yield* recordIn(repository, 'v2.0.0', 'c9', flagged)
        const named = yield* recordIn(repository, 'v2.1.0', 'c9', { previousTag: 'v1.1.0', prerelease: true })
        yield* pass

        for (const release of [found, named]) {
          const detail = yield* detailOf(release?.id)

          expect(detail).toMatchObject({ state: 'read', previousTag: 'v1.1.0' })
          expect(detail?.changeRequests.map(item => item.id)).toEqual([added])
        }
      })
    )

    it.effect('a Run that takes a Release over settles what it starts after as one that records it first does', () =>
      Effect.gen(function* () {
        const { bind, team } = yield* setUp
        const repository = yield* run(bind('taken-over', team.id))
        const runId = yield* newRun
        const unknown = { previousTag: undefined }

        yield* recordIn(repository, 'v1.1.0', 'c7', { ...unknown, prerelease: true })

        for (const tag of ['v2.0.0', 'v2.1.0']) yield* recordIn(repository, tag, 'c9', unknown)
        const full = yield* recordIn(repository, 'v2.0.0', 'c9', { previousTag: 'v1.1.0', runId })

        // Its forge marks no prereleases, so only the Run says it is one.
        const prerelease = yield* recordIn(repository, 'v2.1.0', 'c9', {
          previousTag: 'v1.1.0',
          prerelease: true,
          runId
        })

        yield* recordIn(repository, 'v2.2.0', 'c9', { ...unknown, prerelease: true })

        expect(yield* recordIn(repository, 'v2.2.0', 'c9', { previousTag: 'v1.1.0', runId })).toMatchObject({
          runId,
          prerelease: true,
          previousTag: 'v1.1.0'
        })
        expect(full).toMatchObject({ runId, previousKnown: false })
        expect(prerelease).toMatchObject({ runId, prerelease: true, previousTag: 'v1.1.0', previousKnown: true })
        yield* pass

        expect(yield* detailOf(full?.id)).toMatchObject({ state: 'read', previousTag: 'v1.0.0' })
        expect(yield* recordIn(repository, 'v2.0.0', 'c9', { previousTag: null })).toMatchObject({
          previousTag: 'v1.0.0'
        })

        yield* recordIn(repository, 'v3.0.0', 'c9', unknown)

        expect(yield* recordIn(repository, 'v3.0.0', 'c9', { previousTag: 'v1.1.0', runId })).toMatchObject({
          previousTag: 'v1.0.0',
          previousKnown: true
        })
      })
    )

    it.effect('only merged ChangeRequests of the Release’s repository count', () =>
      Effect.gen(function* () {
        const { newTask } = yield* setUp
        const { team, repository, task, mergedIn } = yield* shipping('counted')
        const elsewhere = yield* shipping('elsewhere')
        const closed = yield* run(newTask('Closed', team.id))

        yield* mergedIn(null, [task], 'open')
        yield* mergedIn('c4', [closed], 'closed')
        yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* pass

        expect(yield* stateOf(task)).toBe('Released')
        expect(yield* stateOf(closed)).toBe('Backlog')
        expect(yield* stateOf(elsewhere.task)).toBe('Backlog')
      })
    )

    /** A Mission of a Vision of its own, with `task` in it. */
    const inMission = (task: Task, name: string) =>
      write(db =>
        Effect.gen(function* () {
          const now = toDate(wallClockMillis())
          const visionId = `vision-${createId()}`
          const missionId = `mission-${createId()}`
          const workspaceId = task.workspaceId

          yield* db
            .insert(visions)
            .values({ id: visionId, workspaceId, name, status: 'active', createdAt: now, updatedAt: now })
          yield* db
            .insert(missions)
            .values({ id: missionId, workspaceId, name, status: 'active', visionId, createdAt: now, updatedAt: now })
          yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, task.id))

          return { missionId, visionId }
        })
      )

    const releasesOf = (task: Task) =>
      write(db =>
        db
          .select()
          .from(taskReleases)
          .where(eq(taskReleases.taskId, task.id))
          .orderBy(taskReleases.releasedAt, taskReleases.createdAt)
      )

    it.effect(
      'records once when a Task became released, in the Mission and Vision it was in, and never for a prerelease',
      () =>
        Effect.gen(function* () {
          const { repository, task } = yield* shipping('task-release')
          const shippedIn = yield* inMission(task, 'Shipped in')

          yield* recordIn(repository, 'v1.1.0-rc.1', 'c5')
          yield* pass
          expect(yield* releasesOf(task)).toEqual([])

          const release = yield* recordIn(repository, 'v1.1.0', 'c7')
          yield* pass
          yield* pass

          expect(yield* releasesOf(task)).toEqual([
            expect.objectContaining({
              missionId: shippedIn.missionId,
              visionId: shippedIn.visionId,
              releaseId: release?.id,
              releaseTag: 'v1.1.0',
              releasedAt: release?.publishedAt,
              revertedAt: null,
              backfilled: false
            })
          ])

          // A move after it shipped leaves where it shipped.
          yield* inMission(task, 'Moved to')
          expect(yield* releasesOf(task)).toEqual([expect.objectContaining({ missionId: shippedIn.missionId })])
        })
    )

    /** Reverts `changeRequestId` as a recorded revert does, settling its Task's record. */
    const revert = (changeRequestId: string, task: Task) =>
      write(db =>
        db.transaction(tx =>
          Effect.gen(function* () {
            yield* tx
              .update(changeRequests)
              .set({ revertedAt: toDate(wallClockMillis()) })
              .where(eq(changeRequests.id, changeRequestId))
            yield* settleTaskReleasesIn(tx, [task.id])
          })
        )
      )

    it.effect('a revert marks its record, and releasing it again records another', () =>
      Effect.gen(function* () {
        const { repository, task, mergedIn, changeRequestId } = yield* shipping('re-released')

        yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* pass
        yield* revert(changeRequestId, task)
        expect(yield* releasesOf(task)).toEqual([
          expect.objectContaining({ releaseTag: 'v1.1.0', revertedAt: expect.any(Date) })
        ])

        yield* mergedIn('c8', [task])
        yield* recordIn(repository, 'v1.2.0', 'c9', { previousTag: 'v1.1.0' })
        yield* pass

        expect(yield* releasesOf(task)).toEqual([
          expect.objectContaining({ releaseTag: 'v1.1.0', revertedAt: expect.any(Date) }),
          expect.objectContaining({ releaseTag: 'v1.2.0', revertedAt: null })
        ])
      })
    )

    it.effect('a revert leaves the record of a Task another released change keeps released', () =>
      Effect.gen(function* () {
        const { repository, task, mergedIn, changeRequestId } = yield* shipping('kept-released')
        yield* mergedIn('c4', [task])

        yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* pass
        yield* revert(changeRequestId, task)

        expect(yield* releasesOf(task)).toEqual([expect.objectContaining({ revertedAt: null })])
      })
    )

    it.effect('a change merged after the Task shipped marks its record, and the Release with it records another', () =>
      Effect.gen(function* () {
        const { repository, task, mergedIn } = yield* shipping('follow-up')

        yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* pass
        yield* mergedIn('c8', [task])
        expect(yield* releasesOf(task)).toEqual([
          expect.objectContaining({ releaseTag: 'v1.1.0', revertedAt: expect.any(Date) })
        ])

        yield* recordIn(repository, 'v1.2.0', 'c9', { previousTag: 'v1.1.0' })
        yield* pass

        expect(yield* releasesOf(task)).toEqual([
          expect.objectContaining({ releaseTag: 'v1.1.0', revertedAt: expect.any(Date) }),
          expect.objectContaining({ releaseTag: 'v1.2.0', revertedAt: null })
        ])
      })
    )

    /** Merges an open ChangeRequest at `revision` as a forge report does, announcing its delivery. */
    const mergeOpen = (changeRequestId: string, revision: string) =>
      write(db =>
        db.transaction(tx =>
          Effect.gen(function* () {
            const [before] = yield* tx.select().from(changeRequests).where(eq(changeRequests.id, changeRequestId))

            const [after] = yield* tx
              .update(changeRequests)
              .set({ status: 'merged', mergeRevision: revision })
              .where(eq(changeRequests.id, changeRequestId))
              .returning()

            if (before === undefined || after === undefined) return yield* Effect.die('no ChangeRequest')

            yield* announceDelivery(tx, before, after)
          })
        )
      )

    it.effect('a follow-up linked while open marks the record when it merges', () =>
      Effect.gen(function* () {
        const { repository, task, mergedIn } = yield* shipping('merged-follow-up')

        yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* pass
        const followUp = yield* mergedIn(null, [task], 'open')
        expect(yield* releasesOf(task)).toEqual([expect.objectContaining({ revertedAt: null })])

        yield* mergeOpen(followUp, 'c8')

        expect(yield* releasesOf(task)).toEqual([
          expect.objectContaining({ releaseTag: 'v1.1.0', revertedAt: expect.any(Date) })
        ])
      })
    )

    it.effect('a change linked later in a newer full Release leaves the moment the Task shipped', () =>
      Effect.gen(function* () {
        const { team, repository, task, mergedIn } = yield* shipping('linked-newer')

        const first = yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* pass
        yield* recordIn(repository, 'v1.2.0', 'c9', { previousTag: 'v1.1.0' })
        yield* pass

        yield* link(yield* mergedIn('c8', []), team.id, task)

        expect(yield* releasesOf(task)).toEqual([
          expect.objectContaining({
            releaseId: first?.id,
            releaseTag: 'v1.1.0',
            releasedAt: first?.publishedAt,
            revertedAt: null
          })
        ])
      })
    )

    it.effect('names the newest Release one of its changes first shipped in, whichever was read last', () =>
      Effect.gen(function* () {
        const { repository, task, mergedIn } = yield* shipping('read-out-of-order')
        yield* mergedIn('c8', [task])
        const earlier = toDate(wallClockMillis() - 60_000)

        const newest = yield* recordIn(repository, 'v1.2.0', 'c9', { previousTag: 'v1.1.0' })
        yield* pass
        expect(yield* releasesOf(task)).toEqual([])

        yield* recordIn(repository, 'v1.1.0', 'c7', { publishedAt: earlier })
        yield* pass

        expect(yield* releasesOf(task)).toEqual([
          expect.objectContaining({ releaseId: newest?.id, releaseTag: 'v1.2.0', releasedAt: newest?.publishedAt })
        ])
      })
    )

    it.effect('an earlier full Release read later with the same change becomes the one it shipped in', () =>
      Effect.gen(function* () {
        const { repository, task } = yield* shipping('earlier-read-later')
        const shippedIn = yield* inMission(task, 'Shipped in')
        const earlier = toDate(wallClockMillis() - 60_000)

        yield* recordIn(repository, 'v1.1.0', 'c7')
        yield* pass
        yield* inMission(task, 'Moved to')
        const first = yield* recordIn(repository, 'v1.0.1', 's1', { publishedAt: earlier })
        yield* pass

        expect(yield* releasesOf(task)).toEqual([
          expect.objectContaining({
            releaseId: first?.id,
            releaseTag: 'v1.0.1',
            releasedAt: earlier,
            missionId: shippedIn.missionId,
            revertedAt: null
          })
        ])
      })
    )

    it.effect("a Run's record that makes a full Release a prerelease marks the records it made", () =>
      Effect.gen(function* () {
        const { repository, task } = yield* shipping('made-prerelease')

        yield* recordIn(repository, 'v1.1.0', 'c7')
        yield* pass
        yield* recordIn(repository, 'v1.1.0', 'c7', { runId: yield* newRun, prerelease: true })

        expect(yield* releasesOf(task)).toEqual([
          expect.objectContaining({ releaseTag: 'v1.1.0', revertedAt: expect.any(Date) })
        ])
      })
    )

    it.effect('a change linked after a revert, in a Release already applied to the Task, records it again', () =>
      Effect.gen(function* () {
        const { team, repository, task, mergedIn, changeRequestId } = yield* shipping('linked-after-revert')

        yield* recordIn(repository, 'v1.1.0', 'c7')
        yield* pass
        yield* revert(changeRequestId, task)

        yield* link(yield* mergedIn('c5', []), team.id, task)

        expect(yield* releasesOf(task)).toEqual([
          expect.objectContaining({ releaseTag: 'v1.1.0', revertedAt: expect.any(Date) }),
          expect.objectContaining({ releaseTag: 'v1.1.0', revertedAt: null })
        ])
      })
    )

    it.effect('a reverted change neither releases its Task nor holds it back', () =>
      Effect.gen(function* () {
        const { repository, task, mergedIn, changeRequestId } = yield* shipping('reverted')
        const { newTask } = yield* setUp
        const team = yield* run(releasing)
        const other = yield* run(newTask('Reverted in part', team.id))

        const revert = (id: string) =>
          write(db =>
            db
              .update(changeRequests)
              .set({ revertedAt: toDate(wallClockMillis()) })
              .where(eq(changeRequests.id, id))
          )

        yield* revert(changeRequestId)
        yield* mergedIn('c4', [other])
        yield* revert(yield* mergedIn('c9', [other]))
        yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* pass

        expect(yield* stateOf(task)).toBe('Backlog')
        expect(yield* stateOf(other)).toBe('Released')
      })
    )

    it.effect('says a change it contains was reverted, and in which later Release', () =>
      Effect.gen(function* () {
        const { repository, mergedIn, changeRequestId } = yield* shipping('revert-shown')
        const revert = yield* mergedIn('c6', [])

        yield* write(db =>
          db
            .update(changeRequests)
            .set({ revertedAt: toDate(wallClockMillis()), revertedByRevision: 'c6' })
            .where(eq(changeRequests.id, changeRequestId))
        )

        const shipped = yield* recordIn(repository, 'v1.1.0', 'c5')
        const later = yield* recordIn(repository, 'v1.2.0', 'c9')
        yield* pass

        const reverted = (yield* detailOf(shipped?.id))?.changeRequests.find(entry => entry.id === changeRequestId)

        expect(reverted?.reverted).toEqual({
          at: expect.any(String),
          revision: 'c6',
          release: { id: later?.id, tag: 'v1.2.0', version: '1.2.0' }
        })
        expect(
          (yield* detailOf(later?.id))?.changeRequests.find(entry => entry.id === revert)?.reverted
        ).toBeUndefined()
      })
    )

    it.effect('moves a Task once per full Release that contains it, so a person’s later move stands', () =>
      Effect.gen(function* () {
        const { actor } = yield* setUp
        const { team, repository, task } = yield* shipping('once')

        yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* pass
        expect(yield* stateOf(task)).toBe('Released')

        yield* run(
          Effect.flatMap(TaskCommands, commands =>
            commands.changeState({
              workspaceId: task.workspaceId,
              taskId: task.id,
              stateId: team.defaultStateId,
              actor
            })
          )
        )
        yield* recordIn(repository, 'v1.2.0-rc.1', 'c6')
        yield* pass
        expect(yield* stateOf(task)).toBe('Backlog')

        yield* recordIn(repository, 'v1.2.0', 'c6')
        yield* pass
        expect(yield* stateOf(task)).toBe('Released')
      })
    )

    it.effect('a Task whose dependant another transaction holds keeps no other Task from moving', () =>
      Effect.gen(function* () {
        const { newTask, actor } = yield* setUp
        const { team, repository, task: first, mergedIn } = yield* shipping('locks')

        const [blocker, dependant] = yield* run(
          Effect.all([newTask('Blocker', team.id), newTask('Dependant', team.id)])
        )

        yield* run(
          Effect.flatMap(TaskCommands, commands =>
            commands.addRelation({
              workspaceId: blocker.workspaceId,
              taskId: blocker.id,
              relatedTaskId: dependant.id,
              kind: 'blocks',
              actor
            })
          )
        )
        yield* mergedIn('c4', [blocker])
        yield* recordIn(repository, 'v1.1.0', 'c5')
        yield* run(readPendingReleases)

        yield* write(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, dependant.id)).for('no key update')
              yield* Effect.forkDetach(run(applyReleasedMilestones))
              yield* Effect.repeat(stateOf(first), {
                until: state => state === 'Released',
                schedule: Schedule.spaced('20 millis')
              }).pipe(Effect.timeout('5 seconds'))
            })
          )
        )
        yield* pass
        expect(yield* stateOf(blocker)).toBe('Released')
      })
    )

    it.effect('names the Release that moved a Task only to those who may see its Team', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, hidden } = yield* setUp
        const { repository, task } = yield* shipping('named')
        const release = yield* recordIn(repository, 'v1.1.0', 'c5')

        yield* write(db =>
          Effect.andThen(
            db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hidden.id)),
            db
              .update(releases)
              .set({ teamId: hidden.id })
              .where(eq(releases.id, release?.id ?? ''))
          )
        )
        yield* pass

        const cause = { kind: 'release', releaseId: release?.id, milestone: 'released' }
        const named = { ...cause, release: { repository: 'acme/named', tag: 'v1.1.0' } }

        expect(yield* releaseCauses(task, { person: ada })).toEqual([named])
        expect(yield* releaseCauses(task, { person: `${workspaceId}-outsider` })).toEqual([cause])
      })
    )

    it.effect('two full Releases read at once move the Task that spans them', () =>
      Effect.gen(function* () {
        const { newTask, merged, bind } = yield* setUp
        const team = yield* run(releasing)

        const spanning = yield* run(
          Effect.forEach([1, 2, 3, 4, 5, 6], number =>
            Effect.gen(function* () {
              const task = yield* newTask(`Spanning ${number}`, team.id)

              const repositories = yield* Effect.forEach(['left', 'right'], side => bind(`${side}-${number}`, team.id))

              for (const repository of repositories)
                yield* merged(`spanning-${repository}`, 'c3', [task], { teamId: team.id, repository })

              return { task, repositories }
            })
          )
        )

        for (const { repositories } of spanning)
          for (const repository of repositories) yield* recordIn(repository, 'v1.1.0', 'c5')

        yield* pass

        expect(yield* Effect.forEach(spanning, ({ task }) => stateOf(task))).toEqual(spanning.map(() => 'Released'))
      })
    )

    it.effect('a Team that maps no state to released sees no Task move', () =>
      Effect.gen(function* () {
        const { team, newTask, merged, bind } = yield* setUp
        const docs = yield* run(bind('docs', team.id))
        const task = yield* run(newTask('Unmapped'))

        yield* run(merged('unmapped', 'c3', [task], { repository: docs }))
        yield* recordIn(docs, 'v1.1.0', 'c5')
        yield* pass

        expect(yield* stateOf(task)).toBe('Backlog')
        expect(yield* releaseCauses(task)).toEqual([])
      })
    )
  })
})
