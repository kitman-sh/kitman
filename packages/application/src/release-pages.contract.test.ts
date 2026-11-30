import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, type DeployStatus, type ReleaseListItem } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  deploys,
  members,
  organizations,
  releaseCommits,
  releases,
  repoBindings,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor, type Task } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as ChangeRequestTasks from './change-request-tasks'
import { KitmanDb, KitmanDbLive } from './db'
import { recordDeployIn } from './deploy-records'
import {
  compareReleases,
  listReleases,
  recordReleaseIn,
  releaseDetail,
  ReleaseHistories,
  unreleasedChanges,
  type ReleaseHistory
} from './release-records'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `release-pages-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

/** One line on `main`, c1 to c9, and a `side` branch from c3 with s1. */
const line = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9']

const ancestry = (head: string): readonly string[] =>
  head.startsWith('s') ? [...line.slice(0, 3), head] : line.slice(0, line.indexOf(head) + 1)

const history: ReleaseHistory = {
  tags: () => Effect.succeed([]),
  resolve: () => Effect.succeed(null),
  reaches: (head, ancestor) => Effect.succeed(ancestry(head).includes(ancestor)),
  commits: (base, head) =>
    Effect.succeed({
      commits: ancestry(head).filter(
        commit => base === undefined || !ancestry(tagged.get(base) ?? base).includes(commit)
      ),
      complete: true
    })
}

const tagged = new Map([
  ['v1.0.0', 'c2'],
  ['v1.1.0-rc.1', 'c5'],
  ['v1.1.0', 'c7']
])

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    database,
    NotificationsPgLive,
    TasksLive.pipe(Layer.provide(admission)),
    Layer.succeed(ReleaseHistories)({ of: () => Effect.succeed(history) })
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const hours = (count: number) => toDate(wallClockMillis() - count * 3_600_000)

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const workspaceId = id
  const ada = UserId.make(`${workspaceId}-ada`)
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
  yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

  const actor: Actor = { type: 'human', id: ada }
  const teams = yield* TeamCommands
  const team = yield* teams.createFirstTeam({ workspaceId, name: 'Platform', member: ada, actor })
  const hidden = yield* teams.create({ workspaceId, name: 'Secret', creator: ada, actor })

  const binding = (name: string, teamId: string) =>
    Effect.as(
      db.insert(repoBindings).values({
        id: `${workspaceId}-${name}`,
        workspaceId,
        teamId,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme',
        name,
        defaultTargetBranch: 'main',
        createdAt: now,
        updatedAt: now
      }),
      `${workspaceId}-${name}`
    )

  const repoBindingId = yield* binding('platform', team.id)
  const secretRepoBindingId = yield* binding('vault', hidden.id)
  const toolsRepoBindingId = yield* binding('tools', team.id)
  const candidatesRepoBindingId = yield* binding('candidates', team.id)
  const busyRepoBindingId = yield* binding('busy', team.id)
  const unreadRepoBindingId = yield* binding('unread', team.id)
  const unrecordedRepoBindingId = yield* binding('unrecorded', team.id)
  const unknownRepoBindingId = yield* binding('unknown', team.id)
  const midLifeRepoBindingId = yield* binding('mid-life', team.id)

  const newTask = (title: string) =>
    Effect.flatMap(TaskCommands, commands =>
      commands.create({ workspaceId, teamId: team.id, title, origin: { kind: 'manual' }, actor })
    )

  const merged = (
    title: string,
    mergeRevision: string | null,
    named: readonly Task[],
    {
      target = 'main',
      teamId = team.id,
      updatedAt = now,
      repo = repoBindingId
    }: { readonly target?: string; readonly teamId?: string; readonly updatedAt?: Date; readonly repo?: string } = {}
  ) =>
    Effect.gen(function* () {
      const changeRequestId = createId()

      yield* db.insert(changeRequests).values({
        id: changeRequestId,
        workspaceId,
        teamId,
        repoBindingId: repo,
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
        status: 'merged',
        mergeRevision,
        lastObservedAt: updatedAt,
        createdByActorType: 'agent',
        createdByActorId: 'run:build',
        createdAt: updatedAt,
        updatedAt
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

  return {
    workspaceId,
    team,
    hidden,
    repoBindingId,
    secretRepoBindingId,
    toolsRepoBindingId,
    candidatesRepoBindingId,
    busyRepoBindingId,
    unreadRepoBindingId,
    unrecordedRepoBindingId,
    unknownRepoBindingId,
    midLifeRepoBindingId,
    newTask,
    merged
  }
})

contract('Release pages', () => {
  afterAll(() => runtime.dispose())

  it.effect("lists a repository's Releases with their contents, shows what waits per branch, and compares two", () =>
    Effect.gen(function* () {
      const {
        workspaceId,
        team,
        hidden,
        repoBindingId,
        secretRepoBindingId,
        toolsRepoBindingId,
        candidatesRepoBindingId,
        busyRepoBindingId,
        unreadRepoBindingId,
        unrecordedRepoBindingId,
        unknownRepoBindingId,
        midLifeRepoBindingId,
        newTask,
        merged
      } = yield* run(seed)

      const reader = { workspaceId, hiddenTeamIds: new Set([hidden.id]) }
      const [first, second, waiting] = yield* run(Effect.all([newTask('First'), newTask('Second'), newTask('Waiting')]))

      const inFirst = yield* run(merged('in-first', 'c3', [first]))
      const inRc = yield* run(merged('in-rc', 'c4', [second]))
      const afterRc = yield* run(merged('after-rc', 'c6', []))
      const unreleased = yield* run(merged('unreleased', 'c8', [waiting]))
      const unrevised = yield* run(merged('unrevised', null, []))
      // Merged before v1.1.0 was published; with no revision, Kitman cannot tell which Release has it.
      yield* run(merged('unrevised-before', null, [], { updatedAt: hours(3) }))
      const onSide = yield* run(merged('on-side', 's1', [], { target: 'side' }))
      const onHotfix = yield* run(merged('on-hotfix', 'h1', [], { target: 'hotfix' }))
      yield* run(merged('secret', 'c9', [], { teamId: hidden.id }))
      // Merged before Kitman recorded any Release of the repository: not what the next Release ships.
      const ancient = yield* run(merged('ancient', 'z0', [], { updatedAt: toDate(Date.UTC(2000, 0, 1)) }))

      const rewrite = (changeRequestId: string, values: Partial<typeof changeRequests.$inferInsert>) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(changeRequests)
              .set({ updatedAt: hours(0), ...values })
              .where(eq(changeRequests.id, changeRequestId))
          )
        )

      // The forge reports it again, as a label or a refresh does: it merged no later for that.
      yield* rewrite(ancient, { title: 'ancient, seen again' })
      // Nor for an Agent recording it as open in between.
      yield* rewrite(ancient, { status: 'open' })
      yield* rewrite(ancient, { status: 'merged' })

      // First recorded long after it merged, as the forge then says.
      const late = yield* run(merged('late', 'z1', []))
      yield* rewrite(late, { mergedAt: toDate(Date.UTC(2000, 0, 1)) })

      /** Records a Release and reads it in one transaction, as another test's sweep of pending Releases would not. */
      const record = (
        tag: string,
        revision: string,
        previousTag: string | null,
        publishedAt: Date,
        {
          repo = repoBindingId,
          teamId = team.id,
          branch = 'main',
          read = true
        }: { readonly repo?: string; readonly teamId?: string; readonly branch?: string; readonly read?: boolean } = {}
      ) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const release = yield* recordReleaseIn(tx, {
                  workspaceId,
                  teamId,
                  repoBindingId: repo,
                  tag,
                  revision,
                  branch,
                  previousTag,
                  notes: `Notes for ${tag}`,
                  publishedAt
                })

                if (release === undefined) return undefined

                if (!read) {
                  // Not due, so no sweep of pending Releases reads it.
                  yield* tx
                    .update(releases)
                    .set({ readAskedAt: toDate(wallClockMillis() + 86_400_000) })
                    .where(eq(releases.id, release.id))

                  return release
                }

                const { commits } = yield* history.commits(previousTag ?? undefined, revision)

                if (commits.length > 0)
                  yield* tx
                    .insert(releaseCommits)
                    .values(commits.map(commit => ({ releaseId: release.id, revision: commit })))
                yield* tx.update(releases).set({ state: 'read' }).where(eq(releases.id, release.id))

                return release
              })
            )
          )
        )

      const v100 = yield* record('v1.0.0', 'c2', null, hours(4))
      const rc = yield* record('v1.1.0-rc.1', 'c5', 'v1.0.0', hours(3))
      const v110 = yield* record('v1.1.0', 'c7', 'v1.0.0', hours(2))
      // Cut by a Team the reader may not see.
      yield* record('v1.0.1', 'h0', null, hours(1), { teamId: hidden.id, branch: 'hotfix' })
      // A Release of a repository the reader may not read, though its Run's Team is theirs.
      const v999 = yield* record('v9.9.9', 'c9', null, hours(1), { repo: secretRepoBindingId })

      const deploy = (
        tag: string,
        target: string,
        status: DeployStatus,
        hoursAgo: number,
        {
          teamId = team.id,
          repo = repoBindingId,
          revision
        }: { readonly teamId?: string; readonly repo?: string; readonly revision?: string } = {}
      ) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              recordDeployIn(tx, {
                workspaceId,
                teamId,
                repoBindingId: repo,
                target,
                tag,
                revision,
                status,
                detail: `${status} ${tag}`,
                sourceKey: createId(),
                deployedAt: hours(hoursAgo)
              })
            )
          )
        )

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(repoBindings)
            .set({ deployTargetsJson: ['staging', 'production'] })
            .where(eq(repoBindings.id, repoBindingId))
        )
      )
      yield* deploy('v1.0.0', 'production', 'deployed', 3.5)
      yield* deploy('v1.1.0-rc.1', 'staging', 'deployed', 2.5)
      yield* deploy('v1.1.0', 'staging', 'deployed', 1.5, { teamId: hidden.id })
      yield* deploy('v1.1.0', 'production', 'failed', 1.25)
      yield* deploy('v1.1.0', 'eu', 'deployed', 1)
      // A failed deploy again leaves it running.
      yield* deploy('v1.1.0', 'eu', 'failed', 0.5)
      // The same tag of another repository.
      yield* deploy('v1.0.0', 'tools', 'deployed', 1, { repo: toolsRepoBindingId })

      const list = (options: Parameters<typeof listReleases>[2]) =>
        run(Effect.flatMap(KitmanDb, db => listReleases(db, reader, options)))

      const listed = yield* list({ repoBindingId })

      expect(listed.items.map(item => [item.tag, item.prerelease])).toEqual([
        ['v1.1.0', false],
        ['v1.1.0-rc.1', true],
        ['v1.0.0', false]
      ])
      expect(listed.nextCursor).toBeUndefined()
      expect(listed.items[0]?.changeRequests.map(item => item.id).sort()).toEqual([inFirst, inRc, afterRc].sort())
      expect(listed.items[1]?.changeRequests.map(item => item.id).sort()).toEqual([inFirst, inRc].sort())
      expect(listed.items[0]?.changeRequests.find(item => item.id === inRc)).toMatchObject({
        provider: 'gitlab',
        tasks: [{ id: second.id }]
      })

      const deployedTo = (item: ReleaseListItem | undefined) =>
        item?.deployTargets.map(({ target, since, latest }) => [target, since, latest.status])

      // In the repository's order, then the targets its list leaves out.
      expect(listed.items.map(deployedTo)).toEqual([
        [
          ['staging', expect.any(String), 'deployed'],
          ['production', undefined, 'failed'],
          ['eu', expect.any(String), 'failed']
        ],
        [['staging', undefined, 'deployed']],
        [['production', expect.any(String), 'deployed']]
      ])
      expect(
        (yield* run(Effect.flatMap(KitmanDb, db => releaseDetail(db, reader, v110?.id ?? ''))))?.deployTargets
      ).toEqual(listed.items[0]?.deployTargets)
      // It is deployed there, but not what a hidden Team's Run or Event says of it.
      expect(listed.items[0]?.deployTargets[0]?.latest.detail).toBeUndefined()
      expect(listed.items[0]?.deployTargets[1]?.latest.detail).toBe('failed v1.1.0')

      yield* deploy('v1.0.0', 'eu', 'rolled_back', 0.25)

      const rolledBack = (yield* list({ repoBindingId })).items

      expect(deployedTo(rolledBack[0])?.at(-1)).toEqual(['eu', undefined, 'failed'])
      expect(deployedTo(rolledBack[2])?.at(-1)).toEqual(['eu', expect.any(String), 'rolled_back'])

      const deployedNewest = () => Effect.map(list({ repoBindingId }), ({ items }) => items[0]?.deployTargets ?? [])

      const onEu = (targets: ReleaseListItem['deployTargets']) =>
        targets.filter(({ target }) => target === 'eu').map(({ since, latest }) => [since, latest.status])

      // Its tag was moved: what was deployed, or failed to, is not the Release's revision.
      yield* deploy('v1.1.0', 'eu', 'deployed', 0.22, { revision: 'c7' })
      yield* deploy('v1.1.0', 'eu', 'failed', 0.21, { revision: 'moved' })
      yield* deploy('v1.1.0', 'moved-only', 'deployed', 0.21, { revision: 'moved' })
      expect(onEu(yield* deployedNewest())).toEqual([[expect.any(String), 'deployed']])

      yield* deploy('v1.1.0', 'eu', 'deployed', 0.2, { revision: 'moved' })
      const moved = (yield* list({ repoBindingId })).items

      expect(onEu(moved[0]?.deployTargets ?? [])).toEqual([[undefined, 'deployed']])
      expect(moved[0]?.deployTargets.map(({ target, latest }) => [target, latest.revision])).toEqual([
        ['staging', 'c7'],
        ['production', 'c7'],
        ['eu', 'c7']
      ])
      expect(
        (yield* run(Effect.flatMap(KitmanDb, db => releaseDetail(db, reader, v110?.id ?? ''))))?.deployTargets
      ).toEqual(moved[0]?.deployTargets)
      expect(deployedTo(moved[2])?.at(-1)).toEqual(['eu', undefined, 'rolled_back'])

      yield* deploy('v1.1.0', 'eu', 'deployed', 0.1, { revision: 'C7' })
      expect(onEu(yield* deployedNewest())).toEqual([[expect.any(String), 'deployed']])

      // A deploy may name its revision shortened, where the Release has all of it.
      const runsAfterDeploy = (released: string, deployed: string, hoursAgo: number) =>
        Effect.gen(function* () {
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .update(releases)
                .set({ revision: released })
                .where(eq(releases.id, v110?.id ?? ''))
            )
          )
          yield* deploy('v1.1.0', 'eu', 'deployed', hoursAgo, { revision: deployed })

          return onEu(yield* deployedNewest()).some(([since]) => since !== undefined)
        })

      expect(yield* runsAfterDeploy('abcdef1234567890abcdef1234567890abcdef12', 'abcdef1', 0.08)).toBe(true)
      expect(yield* runsAfterDeploy('abcdef1234567890abcdef1234567890abcdef12', 'abc', 0.06)).toBe(false)
      // Only a commit's hash is shortened.
      expect(yield* runsAfterDeploy('release-10', 'release-1', 0.04)).toBe(false)
      expect(yield* runsAfterDeploy('c7', 'c7', 0.02)).toBe(true)

      // With no revision recorded on one side, the tag decides.
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(deploys).set({ revision: null }).where(eq(deploys.repoBindingId, repoBindingId))
        )
      )
      expect(onEu(yield* deployedNewest())).toEqual([[expect.any(String), 'deployed']])

      const firstPage = yield* list({ repoBindingId, limit: 2 })

      expect(firstPage.items.map(item => item.tag)).toEqual(['v1.1.0', 'v1.1.0-rc.1'])

      const olderPage = yield* list({ repoBindingId, limit: 2, cursor: firstPage.nextCursor ?? '' })

      expect(olderPage.items.map(item => item.tag)).toEqual(['v1.0.0'])
      expect(olderPage.nextCursor).toBeUndefined()

      const full = yield* list({ repoBindingId, prereleases: false })

      expect(full.items.map(item => item.tag)).toEqual(['v1.1.0', 'v1.0.0'])

      const everywhere = yield* list({})

      expect(everywhere.items.map(item => item.tag)).not.toContain('v9.9.9')
      expect(everywhere.items.map(item => item.tag)).not.toContain('v1.0.1')

      const waits = yield* run(Effect.flatMap(KitmanDb, db => unreleasedChanges(db, reader, repoBindingId)))

      expect(waits?.repository).toBe('acme/platform')
      expect(waits?.branches.map(branch => [branch.branch, branch.default, branch.since, branch.sinceHidden])).toEqual([
        ['main', true, 'v1.1.0', false],
        ['hotfix', false, undefined, true],
        ['side', false, undefined, false]
      ])
      expect(waits?.branches[0]?.changeRequests.map(item => item.id).sort()).toEqual([unreleased, unrevised].sort())
      expect(
        waits?.branches[0]?.changeRequests.find(item => item.id === unreleased)?.tasks.map(task => task.key)
      ).toEqual([waiting.key])
      expect(waits?.branches[1]?.changeRequests.map(item => item.id)).toEqual([onHotfix])
      expect(waits?.branches[2]?.changeRequests.map(item => item.id)).toEqual([onSide])
      expect(
        yield* run(Effect.flatMap(KitmanDb, db => unreleasedChanges(db, reader, secretRepoBindingId)))
      ).toBeUndefined()

      const compare = (from: string | undefined, to: string | undefined) =>
        run(Effect.flatMap(KitmanDb, db => compareReleases(db, reader, from ?? '', to ?? '')))

      const between = yield* compare(v100?.id, v110?.id)

      expect(between).toMatchObject({ from: { tag: 'v1.0.0' }, to: { tag: 'v1.1.0' }, incomplete: false })
      expect(between?.changeRequests.map(item => item.id).sort()).toEqual([inFirst, inRc, afterRc].sort())
      // Given the other way round, the older is still the one compared from.
      expect((yield* compare(v110?.id, rc?.id))?.changeRequests.map(item => item.id)).toEqual([afterRc])

      // Nothing of a repository the reader may not read, whichever way it is asked for.
      expect(yield* run(Effect.flatMap(KitmanDb, db => releaseDetail(db, reader, v999?.id ?? '')))).toBeUndefined()
      expect(yield* compare(v999?.id, v110?.id)).toBeUndefined()

      const tools = (
        tag: string,
        revision: string,
        previousTag: string | null,
        at: Date,
        read = true,
        branch = 'main'
      ) => record(tag, revision, previousTag, at, { repo: toolsRepoBindingId, read, branch })

      const t100 = yield* tools('t1.0.0', 'c2', null, hours(5))
      const tRc = yield* tools('t1.1.0-rc.1', 'c5', 't1.0.0', hours(4), false)
      const t110 = yield* tools('t1.1.0', 'c7', 't1.0.0', hours(3))
      // Its previous full version, t1.2.0, is one Kitman never recorded.
      const t130 = yield* tools('t1.3.0', 'c9', 't1.2.0', hours(2))

      expect((yield* compare(t100?.id, t110?.id))?.incomplete).toBe(false)
      // What the older, not read yet, has is not known.
      expect((yield* compare(tRc?.id, t110?.id))?.incomplete).toBe(true)
      // Kitman's records do not link t1.3.0 back to t1.1.0.
      expect((yield* compare(t110?.id, t130?.id))?.incomplete).toBe(true)

      const candidates = (tag: string, revision: string, previousTag: string | null, at: Date) =>
        record(tag, revision, previousTag, at, { repo: candidatesRepoBindingId })

      const firstRc = yield* candidates('u1.0.0-rc.1', 'c2', null, hours(6))
      const firstFull = yield* candidates('u1.0.0', 'c4', null, hours(5))
      // Both follow u1.9.0, which Kitman never recorded.
      const nextRc = yield* candidates('u2.0.0-rc.1', 'c7', 'u1.9.0', hours(4))
      const laterRc = yield* candidates('u2.0.0-rc.2', 'c9', 'u1.9.0', hours(3))

      expect((yield* compare(firstRc?.id, firstFull?.id))?.incomplete).toBe(false)
      expect((yield* compare(nextRc?.id, laterRc?.id))?.incomplete).toBe(false)
      expect((yield* compare(firstFull?.id, nextRc?.id))?.incomplete).toBe(true)

      const waitingOn = (repo: string, branch = 'main') =>
        Effect.map(run(Effect.flatMap(KitmanDb, db => unreleasedChanges(db, reader, repo))), unreleasedIn =>
          unreleasedIn?.branches.find(item => item.branch === branch)
        )

      const waitingIn = (repo: string) =>
        Effect.map(waitingOn(repo), branch => branch?.changeRequests.map(item => item.id))

      const toMain = (title: string, hoursAgo: number) =>
        run(merged(title, `${title}-revision`, [], { repo: toolsRepoBindingId, updatedAt: hours(hoursAgo) }))

      yield* toMain('in-unrecorded', 2.5)
      const inT140 = yield* toMain('in-unread', 1.5)

      // t1.2.0, which Kitman never recorded, shipped what merged before t1.3.0.
      expect(yield* waitingIn(toolsRepoBindingId)).toEqual([inT140])

      yield* tools('t1.4.0', 'c9', 't1.3.0', hours(1.25), false)
      expect(yield* waitingIn(toolsRepoBindingId)).toEqual([])
      yield* tools('t1.5.0', 'c9', 't1.4.0', hours(1))
      expect(yield* waitingIn(toolsRepoBindingId)).toEqual([])

      const inT160 = yield* toMain('in-branched', 0.75)
      yield* tools('t1.6.0', 'c9', 't1.5.0', hours(0.5), false, 'release/1.6')
      expect(yield* waitingIn(toolsRepoBindingId)).toEqual([inT160])
      expect((yield* waitingOn(toolsRepoBindingId))?.mayBeReleased).toBe(true)
      // The newest Release from main follows one from another branch that is not read.
      yield* tools('t1.7.0', 'c9', 't1.6.0', hours(0.25))
      const afterT170 = yield* toMain('after', 0)

      expect(yield* waitingIn(toolsRepoBindingId)).toEqual([afterT170])
      expect((yield* waitingOn(toolsRepoBindingId))?.mayBeReleased).toBe(false)

      // Every Release is cut from a branch of its own, and x3.1.0, between the other two, is one Kitman lacks.
      for (const repo of [unreadRepoBindingId, unrecordedRepoBindingId]) {
        yield* record('x3.0.0', 'c2', null, hours(6), { repo, branch: 'release/3.0' })

        const inMain = yield* run(merged('in-main', 'm1', [], { repo, updatedAt: hours(5) }))

        expect(yield* waitingOn(repo)).toMatchObject({ changeRequests: [{ id: inMain }], mayBeReleased: false })

        if (repo === unreadRepoBindingId)
          yield* record('x3.1.0', 'c5', 'x3.0.0', hours(4), { repo, branch: 'release/3.1', read: false })

        yield* record('x3.2.0', 'c7', 'x3.1.0', hours(3), { repo, branch: 'release/3.2' })
        expect(yield* waitingOn(repo)).toMatchObject({ changeRequests: [{ id: inMain }], mayBeReleased: true })

        yield* run(merged('later', 'm2', [], { repo, target: 'side', updatedAt: hours(2) }))
        expect((yield* waitingOn(repo, 'side'))?.mayBeReleased).toBe(false)

        // Of those that wait, only ones beyond the listed merged before it.
        yield* run(
          Effect.forEach(
            Array.from({ length: 101 }, (_, index) => index),
            index => merged(`after-${index}`, `n${index}`, [], { repo })
          )
        )
        expect(yield* waitingOn(repo)).toMatchObject({ truncated: true, mayBeReleased: true })
      }

      // Every Release is read and cut from a branch of its own, and the forge has not said what one merged as.
      yield* record('y3.0.0', 'c2', null, hours(6), { repo: unknownRepoBindingId, branch: 'release/3.0' })

      const unknown = yield* run(merged('unknown', null, [], { repo: unknownRepoBindingId, updatedAt: hours(5) }))

      expect(yield* waitingOn(unknownRepoBindingId)).toMatchObject({
        changeRequests: [{ id: unknown }],
        mayBeReleased: false
      })
      yield* record('y3.1.0', 'c5', 'y3.0.0', hours(4), { repo: unknownRepoBindingId, branch: 'release/3.1' })
      yield* run(merged('known', 'k1', [], { repo: unknownRepoBindingId, target: 'known', updatedAt: hours(5) }))
      yield* run(merged('newer', null, [], { repo: unknownRepoBindingId, target: 'newer', updatedAt: hours(3) }))
      expect(yield* waitingOn(unknownRepoBindingId)).toMatchObject({
        changeRequests: [{ id: unknown }],
        mayBeReleased: true
      })
      expect((yield* waitingOn(unknownRepoBindingId, 'known'))?.mayBeReleased).toBe(false)
      expect((yield* waitingOn(unknownRepoBindingId, 'newer'))?.mayBeReleased).toBe(false)

      // z1.0.0, which Kitman never recorded, is older than z1.1.0, whatever else follows it later.
      const midLife = (tag: string, revision: string, hoursAgo: number, branch: string) =>
        record(tag, revision, 'z1.0.0', hours(hoursAgo), { repo: midLifeRepoBindingId, branch })

      yield* midLife('z1.1.0', 'c5', 6, 'main')
      const afterZ110 = yield* run(merged('after-z110', 'z1', [], { repo: midLifeRepoBindingId, updatedAt: hours(5) }))
      yield* midLife('z1.0.1', 's1', 4, 'release/1.0')
      expect(yield* waitingOn(midLifeRepoBindingId)).toMatchObject({
        changeRequests: [{ id: afterZ110 }],
        mayBeReleased: false
      })
      // As from a forge that names no branch.
      yield* midLife('z1.0.2', 's2', 3, 'main')
      expect(yield* waitingIn(midLifeRepoBindingId)).toEqual([afterZ110])

      const quiet = yield* run(merged('quiet', 'q1', [], { repo: busyRepoBindingId, updatedAt: hours(9) }))

      yield* run(
        Effect.forEach(
          Array.from({ length: 101 }, (_, index) => index),
          index => merged(`busy-${index}`, `b${index}`, [], { repo: busyRepoBindingId, target: 'busy' })
        )
      )

      const busy = yield* waitingOn(busyRepoBindingId, 'busy')

      expect([busy?.changeRequests.length, busy?.truncated]).toEqual([100, true])
      expect(yield* waitingOn(busyRepoBindingId)).toMatchObject({ changeRequests: [{ id: quiet }], truncated: false })
    })
  )
})
