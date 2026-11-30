import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, type DeployStatus } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { changeRequests, members, organizations, releaseCommits, releases, repoBindings, runs, users } from '@kitman/db'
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
import { deployTargetsView, recordReleaseIn } from './release-records'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `deploy-targets-view-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(database, NotificationsPgLive, TasksLive.pipe(Layer.provide(admission))).pipe(
    Layer.provideMerge(client)
  )
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const hours = (count: number) => toDate(wallClockMillis() - count * 3_600_000)

const seed = (suffix: string) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const workspaceId = `${id}-${suffix}`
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
          deployTargetsJson: ['staging', 'production', 'eu'],
          createdAt: now,
          updatedAt: now
        }),
        `${workspaceId}-${name}`
      )

    const repoBindingId = yield* binding('platform', team.id)
    const secretRepoBindingId = yield* binding('vault', hidden.id)

    const task = (title: string) =>
      Effect.flatMap(TaskCommands, commands =>
        commands.create({ workspaceId, teamId: team.id, title, origin: { kind: 'manual' }, actor })
      )

    const merged = (title: string, mergeRevision: string, named: readonly Task[]) =>
      Effect.gen(function* () {
        const changeRequestId = createId()

        yield* db.insert(changeRequests).values({
          id: changeRequestId,
          workspaceId,
          teamId: team.id,
          repoBindingId,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: 'acme',
          repositoryName: 'platform',
          providerRepositoryId: 'acme/platform',
          url: `https://gitlab.com/acme/platform/-/merge_requests/${changeRequestId}`,
          externalId: changeRequestId,
          title,
          sourceBranch: title,
          targetBranch: 'main',
          status: 'merged',
          mergeRevision,
          lastObservedAt: now,
          createdByActorType: 'agent',
          createdByActorId: 'run:build',
          createdAt: now,
          updatedAt: now
        })

        for (const linked of named)
          yield* db.transaction(tx =>
            ChangeRequestTasks.linkBySignal(tx, {
              changeRequestId,
              teamId: team.id,
              taskId: linked.id,
              workspaceId,
              actor: { type: 'human', id: 'provider:gitlab' }
            })
          )
      })

    const release = (
      tag: string,
      commits: readonly string[],
      hoursAgo: number,
      { teamId = team.id, repo = repoBindingId }: { readonly teamId?: string; readonly repo?: string } = {}
    ) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const recorded = yield* recordReleaseIn(tx, {
            workspaceId,
            teamId,
            repoBindingId: repo,
            tag,
            revision: commits.at(-1) ?? tag,
            branch: 'main',
            previousTag: null,
            notes: '',
            publishedAt: hours(hoursAgo)
          })

          if (recorded === undefined) return yield* Effect.die(new Error(`${tag} was not recorded`))

          if (commits.length > 0)
            yield* tx
              .insert(releaseCommits)
              .values(commits.map(commit => ({ releaseId: recorded.id, revision: commit })))
          yield* tx.update(releases).set({ state: 'read' }).where(eq(releases.id, recorded.id))

          return recorded
        })
      )

    const deploy = (
      tag: string,
      target: string,
      status: DeployStatus,
      hoursAgo: number,
      {
        teamId = team.id,
        runId,
        revision
      }: { readonly teamId?: string; readonly runId?: string; readonly revision?: string } = {}
    ) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          if (runId !== undefined)
            yield* tx.insert(runs).values({
              id: runId,
              workspaceId,
              teamId,
              loopId: 'deploy',
              // SAFETY: nothing here reads the Run's trigger.
              triggerJson: {} as never,
              // SAFETY: nor its state.
              stateJson: {} as never,
              status: 'completed',
              resourceVersion: 1,
              claimable: false
            })

          return yield* recordDeployIn(tx, {
            workspaceId,
            teamId,
            repoBindingId,
            target,
            tag,
            status,
            runId,
            revision,
            sourceKey: createId(),
            deployedAt: hours(hoursAgo)
          })
        })
      )

    return { workspaceId, team, hidden, repoBindingId, secretRepoBindingId, task, merged, release, deploy }
  })

contract('Deploy Targets view', () => {
  afterAll(() => runtime.dispose())

  it.effect('shows per target what it runs, the Releases that have not reached it, and its Deploys', () =>
    Effect.gen(function* () {
      const { workspaceId, team, hidden, repoBindingId, secretRepoBindingId, task, merged, release, deploy } =
        yield* run(seed('targets'))

      const reader = { workspaceId, hiddenTeamIds: new Set([hidden.id]) }
      const [first, second] = yield* run(Effect.all([task('First'), task('Second')]))

      yield* run(merged('in-v1.1.0', 'c1', [first]))
      yield* run(merged('in-v1.2.0', 'c2', [second]))

      yield* run(release('v1.0.0', ['c0'], 10))
      yield* run(release('v1.1.0', ['c1'], 8))
      yield* run(release('v1.2.0-rc.1', ['c2'], 6))
      yield* run(release('v1.2.0', ['c2'], 4))
      // Cut by a Team the reader may not see.
      yield* run(release('v1.2.1', ['c3'], 2, { teamId: hidden.id }))

      yield* run(deploy('v1.0.0', 'production', 'deployed', 9.5, { runId: `${workspaceId}-run-first` }))
      yield* run(deploy('v1.1.0', 'production', 'deployed', 7.5, { runId: `${workspaceId}-run-second` }))
      yield* run(deploy('v1.2.0', 'production', 'failed', 3.5, { runId: `${workspaceId}-run-failed` }))
      yield* run(deploy('v1.2.0', 'staging', 'deployed', 3, { runId: `${workspaceId}-run-staging` }))
      yield* run(deploy('v1.2.0', 'eu', 'deployed', 3))
      yield* run(deploy('v1.1.0', 'eu', 'rolled_back', 2.5, { runId: `${workspaceId}-run-rollback` }))
      yield* run(deploy('v1.2.0', 'qa', 'deployed', 1, { teamId: hidden.id, runId: `${workspaceId}-run-hidden` }))

      const view = yield* run(Effect.flatMap(KitmanDb, db => deployTargetsView(db, reader, repoBindingId)))

      expect(view?.repository).toBe('acme/platform')
      expect(view?.teamId).toBe(team.id)
      expect(view?.targets.map(target => [target.target, target.listed, target.running?.tag])).toEqual([
        ['staging', true, 'v1.2.0'],
        ['production', true, 'v1.1.0'],
        ['eu', true, 'v1.1.0'],
        ['qa', false, 'v1.2.0']
      ])

      const [staging, production, eu] = view?.targets ?? []

      expect(production?.runningRelease?.tag).toBe('v1.1.0')
      expect(production?.running?.since).toBe(production?.history[1]?.deployedAt)
      expect(production?.waiting.map(waiting => [waiting.tag, waiting.latestDeploy?.status])).toEqual([
        ['v1.2.0', 'failed'],
        ['v1.2.0-rc.1', undefined]
      ])
      expect(production?.waiting[0]?.changeRequests.map(change => change.tasks.map(linked => linked.key))).toEqual([
        [second.key]
      ])
      expect(production?.waitingTruncated).toBe(false)
      expect(production?.history.map(deployed => [deployed.tag, deployed.status, deployed.runId])).toEqual([
        ['v1.2.0', 'failed', `${workspaceId}-run-failed`],
        ['v1.1.0', 'deployed', `${workspaceId}-run-second`],
        ['v1.0.0', 'deployed', `${workspaceId}-run-first`]
      ])

      // Nothing Kitman knows of was cut after what staging runs.
      expect(staging?.waiting).toEqual([])

      // Rolled back to v1.1.0: v1.2.0 reached eu once, and waits again.
      expect(eu?.history.map(deployed => deployed.status)).toEqual(['rolled_back', 'deployed'])
      expect(eu?.waiting.map(waiting => [waiting.tag, waiting.latestDeploy?.status])).toEqual([
        ['v1.2.0', 'deployed'],
        ['v1.2.0-rc.1', undefined]
      ])

      // A Deploy a hidden Team's Run recorded shows, but not its Run.
      expect(view?.targets[3]?.history.map(deployed => [deployed.tag, deployed.runId])).toEqual([['v1.2.0', undefined]])

      expect(yield* run(Effect.flatMap(KitmanDb, db => deployTargetsView(db, reader, secretRepoBindingId)))).toBe(
        undefined
      )
    })
  )

  it.effect('lists every Release as waiting at a target that runs none, and stops at twenty', () =>
    Effect.gen(function* () {
      const { workspaceId, hidden, repoBindingId, release, deploy } = yield* run(seed('many'))
      const reader = { workspaceId, hiddenTeamIds: new Set([hidden.id]) }

      for (let minor = 0; minor < 22; minor++) yield* run(release(`v1.${minor}.0`, [], 30 - minor))

      for (let attempt = 0; attempt < 21; attempt++)
        yield* run(deploy('v1.21.0', 'production', 'failed', 5 - attempt / 10))

      const view = yield* run(Effect.flatMap(KitmanDb, db => deployTargetsView(db, reader, repoBindingId)))
      const staging = view?.targets.find(target => target.target === 'staging')
      const production = view?.targets.find(target => target.target === 'production')

      expect(staging?.running).toBe(undefined)
      expect(staging?.history).toEqual([])
      expect(staging?.waiting).toHaveLength(20)
      expect(staging?.waiting[0]?.tag).toBe('v1.21.0')
      expect(staging?.waitingTruncated).toBe(true)
      expect(production?.history).toHaveLength(20)
      expect(production?.historyTruncated).toBe(true)
      expect(production?.waiting.find(waiting => waiting.tag === 'v1.21.0')?.latestDeploy?.status).toBe('failed')
    })
  )

  it.effect('matches what a target runs to a Release only at its revision, whichever Teams the reader sees', () =>
    Effect.gen(function* () {
      const { workspaceId, hidden, repoBindingId, release, deploy } = yield* run(seed('revisions'))
      const reader = { workspaceId, hiddenTeamIds: new Set([hidden.id]) }

      yield* run(release('v2.0.0', ['d0'], 10))
      // Cut by a Team the reader may not see.
      yield* run(release('v2.1.0', ['d1'], 8, { teamId: hidden.id }))
      yield* run(release('v2.2.0', ['d2'], 6))
      yield* run(release('v2.3.0', ['d3'], 4))

      yield* run(deploy('v2.1.0', 'staging', 'deployed', 3))
      // v2.0.0 was moved after this Deploy: it ran another revision than the Release's.
      yield* run(deploy('v2.0.0', 'production', 'deployed', 5, { revision: 'moved-away' }))
      yield* run(deploy('v2.3.0', 'eu', 'failed', 3.5, { revision: 'moved-away' }))

      const view = yield* run(Effect.flatMap(KitmanDb, db => deployTargetsView(db, reader, repoBindingId)))
      const [staging, production, eu] = view?.targets ?? []

      // What waits is cut from the hidden Release's publication, not from when it was deployed.
      expect(staging?.runningRelease).toBe(undefined)
      expect(staging?.waiting.map(waiting => waiting.tag)).toEqual(['v2.3.0', 'v2.2.0'])

      expect(production?.running?.tag).toBe('v2.0.0')
      expect(production?.runningRelease).toBe(undefined)
      expect(production?.waiting.map(waiting => waiting.tag)).toEqual(['v2.3.0'])

      // A Deploy of another revision of v2.3.0 is not its latest Deploy there.
      expect(eu?.waiting.find(waiting => waiting.tag === 'v2.3.0')?.latestDeploy).toBe(undefined)
    })
  )
})
