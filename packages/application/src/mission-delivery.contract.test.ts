import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, type RepositoryReleaseStatus } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  branchSyncs,
  changeRequests,
  changeRequestTasks,
  members,
  milestones,
  missionMembers,
  organizations,
  questions,
  missions as projects,
  releaseCommits,
  releases,
  repoBindings,
  runIntegrationBranches,
  runs,
  tasks,
  teams,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import type { Notifications } from '@kitman/tasks/application'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb } from './db'
import { ApplicationError } from './errors'
import { deployedLoop } from './deployed-loop.test-support'
import { storeEventIn } from './event.service'
import { setInputDefault } from './input-defaults'
import { recordingKitmanDb } from './loop-runs-benchmark.test-support'
import { intakeIn } from './program-events'
import { missionDelivery, MissionReleases, MissionReleasesLive } from './mission-delivery'
import { listReleaseStatuses } from './release-statuses'
import { releaseNowDue } from './release-trigger'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `project-delivery-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-ws`

const ada = `${id}-ada`

const team = `${id}-team`

const secret = `${id}-secret`

const project = `${id}-project`

const plain = `${id}-plain`

const mixed = `${id}-mixed`

const milestone = `${id}-m1`

const platform = `${id}-platform`

const vault = `${id}-vault`

const reader = { workspaceId, hiddenTeamIds: new Set([secret]) }

const actor = { actorType: 'human' as const, actorId: ada }

const releaseManifest = {
  id: 'release',
  title: 'Release',
  capabilities: [],
  checkout: 'none',
  input: {
    type: 'object',
    properties: {
      tag: { type: 'string' },
      revision: { type: 'string' },
      branch: { type: 'string' },
      repoBindingId: { type: 'string' },
      releaseScope: { type: 'object' },
      closesMission: { type: 'boolean' },
      reopened: { type: 'boolean' },
      version: { type: 'string' },
      candidate: { type: 'boolean' },
      deploy: { type: 'boolean' },
      deployTarget: { type: 'string' },
      deployPromote: { type: 'boolean' },
      prerelease: { type: 'string' },
      continues: { type: 'object' }
    }
  },
  output: { type: 'object' },
  when: [
    {
      name: 'release-due',
      event: 'release.due',
      input: {
        version: 'version',
        candidate: 'candidate',
        closesMission: 'closesMission',
        reopened: 'reopened',
        releaseScope: 'releaseScope',
        repoBindingId: 'repoBindingId',
        branch: 'branch'
      }
    },
    {
      name: 'candidate-due',
      event: 'release.due',
      filter: { candidate: true },
      input: {
        version: 'version',
        candidate: 'candidate',
        releaseScope: 'releaseScope',
        repoBindingId: 'repoBindingId'
      }
    }
  ]
}

const sha = (seed: string) => digestSha256(`${id}:${seed}`, 'hex').slice(0, 40)

const hours = (count: number) => toDate(wallClockMillis() - count * 3_600_000)

const binding = (bindingId: string, teamId: string, name: string) =>
  Effect.flatMap(KitmanDb, db =>
    db.insert(repoBindings).values({
      id: bindingId,
      workspaceId,
      teamId,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      name,
      defaultTargetBranch: 'main',
      createdAt: hours(100),
      updatedAt: hours(100)
    })
  )

const changeRequest = (input: {
  readonly id: string
  readonly repoBindingId: string
  readonly teamId: string
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly status: 'open' | 'merged'
  readonly mergeRevision?: string
  readonly mergeState?: string
  readonly mergedHoursAgo?: number
  readonly taskIds?: readonly string[]
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = hours(1)

    yield* db.insert(changeRequests).values({
      id: input.id,
      workspaceId,
      teamId: input.teamId,
      repoBindingId: input.repoBindingId,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      repositoryName: input.repoBindingId,
      providerRepositoryId: input.repoBindingId,
      url: `https://gitlab.com/acme/${input.id}`,
      externalId: input.id.slice(-6),
      title: input.id,
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      status: input.status,
      ...(input.mergeRevision === undefined ? undefined : { mergeRevision: input.mergeRevision }),
      ...(input.mergedHoursAgo === undefined ? undefined : { mergedAt: hours(input.mergedHoursAgo) }),
      providerMetadataJson: input.mergeState === undefined ? {} : { mergeState: input.mergeState },
      lastObservedAt: now,
      createdByActorType: 'agent',
      createdByActorId: 'run:build',
      createdAt: now,
      updatedAt: now
    })

    for (const taskId of input.taskIds ?? [])
      yield* db.insert(changeRequestTasks).values({
        changeRequestId: input.id,
        taskId,
        workspaceId,
        linkedByActorType: 'agent',
        linkedByActorId: 'run:build'
      })
  })

const release = (input: {
  readonly id: string
  readonly repoBindingId: string
  readonly tag: string
  readonly commits: readonly string[]
  readonly branch: string
  readonly hoursAgo: number
  readonly runId?: string
  readonly teamId?: string
  readonly revision?: string
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(releases).values({
      id: input.id,
      workspaceId,
      teamId: input.teamId ?? team,
      repoBindingId: input.repoBindingId,
      tag: input.tag,
      version: input.tag,
      prerelease: input.tag.includes('-'),
      revision: input.revision ?? input.commits.at(-1) ?? null,
      branch: input.branch,
      source: input.runId === undefined ? 'forge' : 'run',
      runId: input.runId ?? null,
      state: 'read',
      publishedAt: hours(input.hoursAgo)
    })

    if (input.commits.length > 0)
      yield* db.insert(releaseCommits).values(input.commits.map(revision => ({ releaseId: input.id, revision })))
  })

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = hours(100)

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Acme', slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
  yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })
  yield* seedTeam(db, { workspaceId, teamId: team, key: 'PLT' })
  yield* seedTeam(db, { workspaceId, teamId: secret, key: 'SEC' })
  yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, secret))

  yield* binding(platform, team, 'platform')
  yield* binding(vault, secret, 'vault')

  yield* db.insert(projects).values([
    {
      id: project,
      workspaceId,
      name: 'Release flows',
      plannedVersion: '0.15.0',
      status: 'active',
      targetBranch: 'release/0.15'
    },
    { id: plain, workspaceId, name: 'Ongoing', status: 'active' },
    { id: mixed, workspaceId, name: 'Shared', status: 'active' }
  ])
  yield* db.insert(milestones).values({ id: milestone, missionId: project, name: 'Flows', position: 0 })

  const task = (
    taskId: string,
    teamId: string,
    key: string,
    number: number,
    state: 'Done' | 'In Progress' | 'Canceled',
    repoBindingId: string,
    scope: { readonly missionId: string; readonly milestoneId?: string }
  ) =>
    Effect.gen(function* () {
      yield* seedTask(db, {
        id: taskId,
        workspaceId,
        teamId,
        key,
        number,
        state,
        repoBindingId,
        title: `${key}-${number}`
      })
      yield* db
        .update(tasks)
        .set({ missionId: scope.missionId, milestoneId: scope.milestoneId ?? null })
        .where(eq(tasks.id, taskId))
    })

  // PLT-1 is released in 0.14.0; PLT-2 merged since and waits; PLT-3 is still in progress; PLT-6 is Done with no merge;
  // PLT-7 merged though its Team has it in progress; SEC-1 is in a Team Ada is not in.
  yield* task(`${id}-t1`, team, 'PLT', 1, 'Done', platform, { missionId: project, milestoneId: milestone })
  yield* task(`${id}-t2`, team, 'PLT', 2, 'Done', platform, { missionId: project, milestoneId: milestone })
  yield* task(`${id}-t3`, team, 'PLT', 3, 'In Progress', platform, { missionId: project })
  yield* task(`${id}-t6`, team, 'PLT', 6, 'Done', platform, { missionId: project })
  yield* task(`${id}-t7`, team, 'PLT', 7, 'In Progress', platform, { missionId: project })
  yield* task(`${id}-s1`, secret, 'SEC', 1, 'Done', vault, { missionId: project })
  // PLT-4 merged into main; PLT-5 into its epic's branch, which merged into main after; PLT-8 into one that merged before.
  yield* task(`${id}-p1`, team, 'PLT', 4, 'Done', platform, { missionId: plain })
  yield* task(`${id}-p2`, team, 'PLT', 5, 'Done', platform, { missionId: plain })
  yield* task(`${id}-p3`, team, 'PLT', 8, 'Done', platform, { missionId: plain })
  // In a repository Ada may read, SEC-2's work is a Team's she may not see.
  yield* task(`${id}-x1`, team, 'PLT', 9, 'Done', platform, { missionId: mixed })
  yield* task(`${id}-x2`, secret, 'SEC', 2, 'Done', platform, { missionId: mixed })

  yield* changeRequest({
    id: `${id}-cr1`,
    repoBindingId: platform,
    teamId: team,
    sourceBranch: 'plt-1',
    targetBranch: 'release/0.15',
    status: 'merged',
    mergeRevision: sha('cr1'),
    taskIds: [`${id}-t1`]
  })
  yield* changeRequest({
    id: `${id}-cr2`,
    repoBindingId: platform,
    teamId: team,
    sourceBranch: 'plt-2',
    targetBranch: 'release/0.15',
    status: 'merged',
    mergeRevision: sha('cr2'),
    taskIds: [`${id}-t2`]
  })
  yield* changeRequest({
    id: `${id}-cr7`,
    repoBindingId: platform,
    teamId: team,
    sourceBranch: 'plt-7',
    targetBranch: 'release/0.15',
    status: 'merged',
    mergeRevision: sha('cr7'),
    taskIds: [`${id}-t7`]
  })
  yield* changeRequest({
    id: `${id}-deliver`,
    repoBindingId: platform,
    teamId: team,
    sourceBranch: 'release/0.15',
    targetBranch: 'main',
    status: 'open',
    mergeState: 'need_rebase'
  })
  yield* changeRequest({
    id: `${id}-vault-deliver`,
    repoBindingId: vault,
    teamId: secret,
    sourceBranch: 'release/0.15',
    targetBranch: 'main',
    status: 'open',
    mergeState: 'mergeable'
  })
  yield* changeRequest({
    id: `${id}-vault-cr`,
    repoBindingId: vault,
    teamId: secret,
    sourceBranch: 'sec-1',
    targetBranch: 'release/0.15',
    status: 'merged',
    mergeRevision: sha('vault'),
    taskIds: [`${id}-s1`]
  })
  yield* changeRequest({
    id: `${id}-plain-cr`,
    repoBindingId: platform,
    teamId: team,
    sourceBranch: 'plt-4',
    targetBranch: 'main',
    status: 'merged',
    mergeRevision: sha('plain'),
    taskIds: [`${id}-p1`]
  })

  yield* changeRequest({
    id: `${id}-p2-cr`,
    repoBindingId: platform,
    teamId: team,
    sourceBranch: 'plt-5',
    targetBranch: 'epic/PLT-5',
    status: 'merged',
    mergeRevision: sha('p2'),
    mergedHoursAgo: 3,
    taskIds: [`${id}-p2`]
  })
  yield* changeRequest({
    id: `${id}-epic5`,
    repoBindingId: platform,
    teamId: team,
    sourceBranch: 'epic/PLT-5',
    targetBranch: 'main',
    status: 'merged',
    mergeRevision: sha('epic5'),
    mergedHoursAgo: 2
  })
  yield* changeRequest({
    id: `${id}-p3-cr`,
    repoBindingId: platform,
    teamId: team,
    sourceBranch: 'plt-8',
    targetBranch: 'epic/PLT-8',
    status: 'merged',
    mergeRevision: sha('p3'),
    mergedHoursAgo: 1,
    taskIds: [`${id}-p3`]
  })
  yield* changeRequest({
    id: `${id}-epic8`,
    repoBindingId: platform,
    teamId: team,
    sourceBranch: 'epic/PLT-8',
    targetBranch: 'main',
    status: 'merged',
    mergeRevision: sha('epic8'),
    mergedHoursAgo: 2
  })
  yield* changeRequest({
    id: `${id}-x1-cr`,
    repoBindingId: platform,
    teamId: team,
    sourceBranch: 'plt-9',
    targetBranch: 'main',
    status: 'merged',
    mergeRevision: sha('x1'),
    taskIds: [`${id}-x1`]
  })
  yield* changeRequest({
    id: `${id}-x2-cr`,
    repoBindingId: platform,
    teamId: secret,
    sourceBranch: 'sec-2',
    targetBranch: 'main',
    status: 'merged',
    mergeRevision: sha('x2'),
    taskIds: [`${id}-x2`]
  })

  // Only SEC-2's work ties this Release to the shared Project.
  yield* release({
    id: `${id}-r009`,
    repoBindingId: platform,
    tag: '0.0.9',
    commits: [sha('x2')],
    branch: 'main',
    hoursAgo: 30
  })
  yield* release({
    id: `${id}-r014`,
    repoBindingId: platform,
    tag: '0.14.0',
    commits: [sha('cr1')],
    branch: 'release/0.15',
    hoursAgo: 10
  })
  yield* release({
    id: `${id}-other`,
    repoBindingId: platform,
    tag: '0.13.0',
    commits: [sha('x')],
    branch: 'main',
    hoursAgo: 20
  })
  yield* release({
    id: `${id}-vault-r`,
    repoBindingId: vault,
    tag: '1.0.0',
    commits: [sha('vault')],
    branch: 'release/0.15',
    hoursAgo: 5,
    teamId: secret
  })

  yield* deployedLoop({
    workspaceId,
    digest: digestSha256(`${id}:release`, 'hex'),
    loopSlug: 'release',
    manifest: releaseManifest,
    bundle: 'release',
    deployedForUserId: ada
  })

  yield* db.transaction(tx =>
    Effect.gen(function* () {
      yield* setInputDefault(tx, {
        workspaceId,
        projectId: project,
        loop: 'release',
        when: 'release-due',
        values: { deployTarget: 'staging' },
        off: false,
        userId: ada
      })
      yield* setInputDefault(tx, {
        workspaceId,
        loop: 'release',
        values: { prerelease: 'rc' },
        off: false,
        userId: ada
      })
    })
  )
})

contract('A Project page says where its work is, what waits and what it released, and Release now releases it', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  let statements = 0

  const database = Layer.merge(
    recordingKitmanDb(() => {
      statements++
    }),
    TasksLive
  )

  const runtime = ManagedRuntime.make(
    Layer.merge(database, MissionReleasesLive.pipe(Layer.provide(database))).pipe(Layer.provideMerge(client))
  )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | MissionReleases | Notifications>) =>
    Effect.promise(() => runtime.runPromise(Effect.provideService(effect, TeamReader, { person: ada })))

  const seeded = Effect.promise(() => runtime.runPromise(seed))

  const read = (projectId: string) => run(KitmanDb.use(db => missionDelivery(db, reader, projectId)))

  type Request = {
    readonly projectId?: string
    readonly milestoneId?: string
    readonly when?: string
    readonly preview: boolean
    readonly confirm?: string
  }

  const releaseNow = (options: Request) =>
    run(
      Effect.flatMap(MissionReleases, releases =>
        releases.release(reader, { projectId: project, ...options, actor, requestedByUserId: ada })
      )
    )

  const refusal = (options: Request) =>
    run(
      Effect.flatMap(MissionReleases, releases =>
        Effect.flip(releases.release(reader, { projectId: project, ...options, actor, requestedByUserId: ada }))
      )
    ).pipe(Effect.map(error => (error instanceof ApplicationError ? error.code : String(error))))

  const releaseStatuses = run(
    Effect.map(
      KitmanDb.use(db => listReleaseStatuses(db, reader, { mayRelease: true })),
      ({ items }) => items
    )
  )

  const offeredMissions = (row: RepositoryReleaseStatus | undefined) =>
    row?.projectedStatus.action?.kind === 'release-now'
      ? row.projectedStatus.action.missions.map(({ name }) => name)
      : []

  const statusOf = (repoBindingId: string) =>
    Effect.map(releaseStatuses, rows => rows.find(row => row.repoBindingId === repoBindingId))

  /** A repository that released 1.0.0 50 hours ago and 1.1.0, with the merges of `shipped`, 10 hours ago from main. */
  const releasedRepository = (
    name: string,
    shipped: readonly string[],
    merges: readonly (readonly [
      name: string,
      source: string,
      target: string,
      hoursAgo: number,
      taskIds?: readonly string[],
      mergeRevision?: null
    ])[]
  ) =>
    Effect.gen(function* () {
      const repoBindingId = `${id}-${name}`

      yield* run(binding(repoBindingId, team, name))

      for (const [tag, hoursAgo, commits] of [
        ['1.0.0', 50, ['first']],
        ['1.1.0', 10, shipped]
      ] as const)
        yield* run(
          release({
            id: `${repoBindingId}-${tag}`,
            repoBindingId,
            tag,
            commits: commits.map(commit => sha(`${name}-${commit}`)),
            branch: 'main',
            hoursAgo
          })
        )

      for (const [merge, sourceBranch, targetBranch, mergedHoursAgo, taskIds = [], mergeRevision] of merges)
        yield* run(
          changeRequest({
            id: `${repoBindingId}-${merge}`,
            repoBindingId,
            teamId: team,
            sourceBranch,
            targetBranch,
            status: 'merged',
            ...(mergeRevision === null ? undefined : { mergeRevision: sha(`${name}-${merge}`) }),
            mergedHoursAgo,
            taskIds
          })
        )

      return repoBindingId
    })

  /** Previews, then starts exactly that plan. */
  const confirmed = (options: Omit<Request, 'preview' | 'confirm'>) =>
    Effect.flatMap(releaseNow({ ...options, preview: true }), shown =>
      releaseNow({ ...options, preview: false, confirm: shown.plan })
    )

  const runRow = (runId: string | undefined) =>
    Effect.map(
      run(
        KitmanDb.use(db =>
          db
            .select()
            .from(runs)
            .where(and(eq(runs.workspaceId, workspaceId), eq(runs.id, runId ?? '')))
        )
      ),
      ([row]) => row
    )

  const releaseRuns = run(
    KitmanDb.use(db => db.select({ id: runs.id }).from(runs).where(eq(runs.workspaceId, workspaceId)))
  )

  const settle = (runId: string | undefined, output: { readonly status: string; readonly tag?: string }) =>
    run(
      KitmanDb.use(db =>
        db
          .update(runs)
          .set({ status: 'completed', outputJson: { reason: 'it ended', ...output } })
          .where(eq(runs.id, runId ?? ''))
      )
    )

  afterAll(() => runtime.dispose())

  it.live('shows each repository the reader may read: its target branch, delivery, unreleased Tasks and Releases', () =>
    Effect.gen(function* () {
      yield* seeded

      const delivery = yield* read(project)

      expect(delivery?.repositories.map(repository => repository.repoBindingId)).toEqual([platform])

      const [repository] = delivery?.repositories ?? []

      expect(repository).toMatchObject({
        repository: 'acme/platform',
        defaultBranch: 'main',
        targetBranch: 'release/0.15',
        branch: 'release/0.15',
        delivering: { id: `${id}-deliver`, sourceBranch: 'release/0.15', targetBranch: 'main', state: 'behind' },
        teamId: team,
        releasesTruncated: false
      })
      // PLT-7's merge counts though its Team has it in progress; PLT-6 is Done with nothing merged.
      expect(repository?.unreleased.map(task => [task.key, task.changeRequests.map(cr => cr.id)])).toEqual([
        ['PLT-2', [`${id}-cr2`]],
        ['PLT-7', [`${id}-cr7`]]
      ])
      expect(repository?.releases.map(entry => entry.tag)).toEqual(['0.14.0'])
      // The Project's close, in the Team it would run in; what the clause binds from the Event is not a default.
      expect(repository?.inputDefaults).toEqual([
        {
          when: 'release-due',
          defaults: expect.arrayContaining([
            { field: 'deployTarget', value: 'staging', layer: 'mission', when: 'release-due' },
            { field: 'prerelease', value: 'rc', layer: 'workspace' }
          ])
        }
      ])
      expect(repository?.inputDefaults[0]?.defaults.map(entry => entry.field).toSorted()).toEqual([
        'deployTarget',
        'prerelease'
      ])
    })
  )

  it.live(
    'shows a Project with no target branch its unreleased Tasks on the base branch, through a delivered epic',
    () =>
      Effect.gen(function* () {
        const delivery = yield* read(plain)
        const [repository] = delivery?.repositories ?? []

        expect(repository).toMatchObject({ targetBranch: null, branch: 'main' })
        expect(repository?.delivering).toBeUndefined()
        // PLT-8's work merged into its epic's branch after that branch had merged into main.
        expect(repository?.unreleased.map(task => task.key)).toEqual(['PLT-4', 'PLT-5'])

        // The epic's branch was squashed into main, so the Release holds only its delivering ChangeRequest's revision.
        yield* run(
          release({
            id: `${id}-r-epic`,
            repoBindingId: platform,
            tag: '0.0.10',
            commits: [sha('epic5')],
            branch: 'main',
            hoursAgo: 1
          })
        )

        const released = yield* read(plain)

        expect(released?.repositories[0]?.unreleased.map(task => task.key)).toEqual(['PLT-4'])
      })
  )

  it.live("shows none of a hidden Team's work in a shared repository, nor plans it", () =>
    Effect.gen(function* () {
      const delivery = yield* read(mixed)
      const [repository] = delivery?.repositories ?? []

      expect(repository?.unreleased.map(task => task.key)).toEqual(['PLT-9'])
      expect(repository?.releases.map(entry => entry.tag)).toEqual([])

      const plan = yield* releaseNow({ projectId: mixed, preview: true })

      // The Release's own Team may not read SEC-2 either, so its scope leaves it out.
      expect(plan.repositories[0]?.blocked).toBeUndefined()
      expect(plan.repositories[0]?.tasks.map(task => task.key)).toEqual(['PLT-9'])
      expect(plan.repositories[0]?.input.releaseScope).toMatchObject({ tasks: [{ key: 'PLT-9' }] })
    })
  )

  it.live('previews what it tags, ships and deploys for a Milestone, naming the When Clause where two apply', () =>
    Effect.gen(function* () {
      const ambiguous = yield* releaseNow({ milestoneId: milestone, preview: true })

      expect(ambiguous.repositories[0]).toMatchObject({
        whenClauses: ['release-due', 'candidate-due'],
        blocked: 'More than one When Clause of Release applies: name one with when, as release-due or candidate-due'
      })

      const result = yield* releaseNow({ milestoneId: milestone, when: 'release-due', preview: true })

      expect(result.preview).toBe(true)
      expect(result.repositories).toHaveLength(1)
      expect(result.repositories[0]).toMatchObject({
        repoBindingId: platform,
        kind: 'milestone',
        milestoneId: milestone,
        milestoneName: 'Flows',
        when: 'release-due',
        branch: 'release/0.15',
        base: 'main',
        version: '0.15.0',
        candidate: true,
        deployTarget: 'staging',
        input: {
          deployTarget: 'staging',
          prerelease: 'rc',
          candidate: true,
          version: '0.15.0',
          repoBindingId: platform
        }
      })
      expect(result.repositories[0]?.merges).toBeUndefined()
      // PLT-1 is in 0.14.0 already.
      expect(result.repositories[0]?.tasks.map(task => task.key)).toEqual(['PLT-2'])
      expect(result.repositories[0]?.input).toMatchObject({ closesMission: false })
      expect(result.repositories[0]?.input.reopened).toBeUndefined()
      expect(result.repositories[0]?.runId).toBeUndefined()
      expect(yield* releaseRuns).toEqual([])
    })
  )

  it.live('starts only the plan a preview showed', () =>
    Effect.gen(function* () {
      expect(yield* refusal({ preview: false })).toBe('release_plan_unconfirmed')
      expect(yield* refusal({ preview: false, confirm: 'another plan' })).toBe('release_plan_changed')
      expect(yield* releaseRuns).toEqual([])
    })
  )

  it.live(
    "starts one Release as the Project's close however often it is confirmed at once, with that clause's Input Defaults",
    () =>
      Effect.gen(function* () {
        const shown = yield* releaseNow({ preview: true })

        expect(shown.repositories[0]).toMatchObject({ kind: 'mission', version: '0.15.0', candidate: false })
        expect(shown.repositories[0]?.tasks.map(task => task.key)).toEqual(['PLT-2', 'PLT-7'])

        const both = yield* Effect.all(
          [
            Effect.exit(releaseNow({ preview: false, confirm: shown.plan })),
            Effect.exit(releaseNow({ preview: false, confirm: shown.plan }))
          ],
          { concurrency: 2 }
        )

        const started = both
          .flatMap(exit => (Exit.isSuccess(exit) ? exit.value.repositories : []))
          .flatMap(plan => (plan.runId === undefined ? [] : [plan.runId]))

        expect(started).toHaveLength(1)
        expect(yield* releaseRuns).toHaveLength(1)

        const row = yield* runRow(started[0])

        expect(row?.repoBindingId).toBe(platform)
        // Its manifest names no role, as a Kit built before 0.15.0 does: the Loop id release plays the release role.
        expect(row).toMatchObject({ loopId: 'release', role: 'release' })
        expect(row?.inputJson).toMatchObject({
          repoBindingId: platform,
          version: '0.15.0',
          candidate: false,
          closesMission: true,
          deployTarget: 'staging',
          releaseScope: { kind: 'mission', missionId: project, tasks: [{ key: 'PLT-2' }, { key: 'PLT-7' }] }
        })
        expect(row?.triggerJson).toMatchObject({ event: 'release.due' })
        expect(row?.inputSourcesJson).toEqual(
          expect.arrayContaining([{ field: 'deployTarget', layer: 'mission', when: 'release-due' }])
        )

        const waiting = yield* releaseNow({ preview: true })

        expect(waiting.repositories[0]?.blocked).toBe(`Release Run ${started[0]} of it is still running`)
      })
  )

  it.live('starts again, cutting the same version, after a Release that published nothing', () =>
    Effect.gen(function* () {
      const [first] = yield* releaseRuns

      // Rejected notes name the tag they proposed; nothing was published.
      yield* settle(first?.id, { status: 'rejected', tag: '0.15.0' })

      const delivery = yield* read(project)

      expect(delivery?.repositories[0]?.latestRun).toMatchObject({
        runId: first?.id,
        failed: true,
        outcome: 'rejected'
      })
      expect(delivery?.repositories[0]?.latestRun?.published).toBeUndefined()

      const again = yield* releaseNow({ preview: true })

      expect(again.repositories[0]?.continues).toBeUndefined()
      expect(again.repositories[0]).toMatchObject({ version: '0.15.0', candidate: false })
    })
  )

  it.live('starts again after the mission-version cutover drained a Release that read the version from the name', () =>
    Effect.gen(function* () {
      const [first] = yield* releaseRuns

      // As the cutover leaves it: canceled before 0.15.0 was cut from "0.15.0 - Release flows", and not resumable.
      yield* run(
        KitmanDb.use(db =>
          db
            .update(runs)
            .set({
              status: 'canceled',
              notResumableReason: 'Started before the planned version; start it again',
              inputJson: sql`${runs.inputJson} || '{"scheme": "project-name"}'::jsonb`
            })
            .where(eq(runs.id, first?.id ?? ''))
        )
      )

      const again = yield* releaseNow({ preview: true })

      expect(again.repositories[0]?.continues).toBeUndefined()
      expect(again.repositories[0]).toMatchObject({ kind: 'mission', version: '0.15.0', candidate: false })
      expect(again.repositories[0]?.input).toMatchObject({ version: '0.15.0' })
      expect(again.repositories[0]?.input).not.toHaveProperty('scheme')
    })
  )

  it.live('deploys the published tag again after a deploy failed, cutting no second version', () =>
    Effect.gen(function* () {
      const second = (yield* confirmed({})).repositories[0]?.runId

      // It published 0.15.0 and its promotion failed.
      yield* settle(second, { status: 'deploy_failed', tag: '0.15.0' })
      yield* run(
        KitmanDb.use(db =>
          db
            .update(runs)
            .set({ inputJson: sql`${runs.inputJson} || '{"deployPromote": true}'::jsonb` })
            .where(eq(runs.id, second ?? ''))
        )
      )
      yield* run(
        release({
          id: `${id}-r015`,
          repoBindingId: platform,
          tag: '0.15.0',
          commits: [sha('cr2'), sha('cr7')],
          revision: sha('head'),
          branch: 'release/0.15',
          hoursAgo: 0,
          runId: second ?? ''
        })
      )

      const delivery = yield* read(project)

      expect(delivery?.repositories[0]?.latestRun).toMatchObject({
        runId: second,
        failed: true,
        outcome: 'deploy_failed',
        published: { runId: second, tag: '0.15.0', revision: sha('head') }
      })
      expect(delivery?.repositories[0]?.releases.map(entry => entry.tag)).toEqual(['0.15.0', '0.14.0'])

      const inTeam = (teamId: string) =>
        run(
          KitmanDb.use(db =>
            db
              .update(releases)
              .set({ teamId })
              .where(eq(releases.id, `${id}-r015`))
          )
        )

      // Published in a Team Ada may not see, its tag is not shown, nor is the version cut again.
      yield* inTeam(secret)
      expect((yield* read(project))?.repositories[0]?.latestRun?.published).toBeUndefined()

      const [hidden] = (yield* releaseNow({ preview: true })).repositories

      expect(hidden).toMatchObject({ blocked: 'It releases in a Team you may not see' })
      expect(hidden?.continues).toBeUndefined()
      yield* inTeam(team)

      const shown = yield* releaseNow({ preview: true })

      expect(shown.repositories[0]?.continues).toEqual({ runId: second, tag: '0.15.0', revision: sha('head') })

      const third = (yield* releaseNow({ preview: false, confirm: shown.plan })).repositories[0]?.runId
      const continued = yield* runRow(third)

      expect(continued?.inputJson).toMatchObject({
        continues: { runId: second, tag: '0.15.0', revision: sha('head') },
        version: '0.15.0',
        closesMission: true,
        deployTarget: 'staging',
        deployPromote: true,
        releaseScope: { kind: 'mission', missionId: project }
      })

      // Its deploy failed too: the next continues the same publication.
      yield* settle(third, { status: 'deploy_failed', tag: '0.15.0' })

      const fourth = yield* releaseNow({ preview: true })

      expect(fourth.repositories[0]?.continues).toEqual({ runId: second, tag: '0.15.0', revision: sha('head') })

      // Its export failed after it deployed: a promotion would skip production, which runs the tag, and export nothing.
      yield* settle(third, { status: 'export_failed', tag: '0.15.0' })

      const exportAgain = yield* releaseNow({ preview: true })
      const fifth = (yield* releaseNow({ preview: false, confirm: exportAgain.plan })).repositories[0]?.runId

      expect((yield* runRow(fifth))?.inputJson).toMatchObject({
        continues: { runId: second, tag: '0.15.0', revision: sha('head') },
        deployTarget: 'staging',
        deployPromote: false
      })

      // Once it is deployed, the Project's next Release cuts the next patch rather than 0.15.0 again.
      yield* settle(fifth, { status: 'deployed', tag: '0.15.0' })

      const released = yield* releaseNow({ preview: true })

      expect(released.repositories[0]?.continues).toBeUndefined()
      expect(released.repositories[0]).toMatchObject({
        tasks: [],
        blocked:
          'None of its Tasks has a merge on release/0.15 that is not released yet, so there is nothing to release'
      })

      yield* run(
        changeRequest({
          id: `${id}-cr3`,
          repoBindingId: platform,
          teamId: team,
          sourceBranch: 'plt-3',
          targetBranch: 'release/0.15',
          status: 'merged',
          mergeRevision: sha('cr3'),
          mergedHoursAgo: 0,
          taskIds: [`${id}-t3`]
        })
      )

      const next = yield* releaseNow({ preview: true })

      expect(next.repositories[0]?.continues).toBeUndefined()
      expect(next.repositories[0]?.blocked).toBeUndefined()
      expect(next.repositories[0]?.tasks.map(task => task.key)).toEqual(['PLT-3'])
      // The shipped Kit's project-name gives the next free patch only when told the version is taken.
      expect(next.repositories[0]).toMatchObject({
        version: '0.15.1',
        candidate: false,
        input: { version: '0.15.1', closesMission: true, reopened: true }
      })
    })
  )

  it.live("counts a last Milestone's Release that cut the Project's version as the Project's", () =>
    Effect.gen(function* () {
      const [latest] =
        (yield* read(project))?.repositories.flatMap(repository =>
          repository.latestRun === undefined ? [] : [repository.latestRun]
        ) ?? []

      const row = yield* runRow(latest?.runId)
      const input = RuntimeType.isJsonObject(row?.inputJson) ? row.inputJson : {}

      yield* run(
        KitmanDb.use(db =>
          db
            .update(runs)
            .set({
              inputJson: {
                ...input,
                candidate: false,
                releaseScope: { kind: 'milestone', missionId: project, milestoneId: milestone, tasks: [] }
              }
            })
            .where(eq(runs.id, latest?.runId ?? ''))
        )
      )

      expect((yield* read(project))?.repositories[0]?.latestRun).toMatchObject({
        runId: latest?.runId,
        kind: 'mission'
      })

      const asMilestone = yield* releaseNow({ milestoneId: milestone, when: 'release-due', preview: true })

      expect(asMilestone.repositories[0]).toMatchObject({ candidate: true })
      expect(asMilestone.repositories[0]?.continues).toBeUndefined()
    })
  )

  it.live('delivers the Project with a Loop of another id that has the release role, refusing two such Loops', () =>
    Effect.gen(function* () {
      yield* run(
        deployedLoop({
          workspaceId,
          teamId: team,
          digest: digestSha256(`${id}:ship`, 'hex'),
          loopSlug: 'ship',
          manifest: { ...releaseManifest, id: 'ship', role: 'release' },
          bundle: 'ship',
          deployedForUserId: ada
        })
      )

      const both = yield* releaseNow({ preview: true })

      const bothNamed =
        /^More than one Loop of the release role has a When Clause on release\.due its Team has on: (release and ship|ship and release); keep one$/

      expect(both.repositories[0]?.runId).toBeUndefined()
      expect(both.repositories[0]?.blocked).toMatch(bothNamed)
      expect((yield* read(project))?.repositories[0]?.releaseRefused).toMatch(bothNamed)

      // The Project's close starts neither, and records why for each.
      const closed = yield* run(
        KitmanDb.use(db =>
          db.transaction(tx =>
            Effect.gen(function* () {
              const [due] = yield* releaseNowDue(tx, {
                workspaceId,
                projectId: project,
                repoBindingIds: [platform],
                at: toDate(wallClockMillis()),
                key: createId()
              })

              return due?.event === undefined ? [] : yield* intakeIn(tx, yield* storeEventIn(tx, due.event))
            })
          )
        )
      )

      expect(closed.map(start => start.loop).toSorted()).toEqual(['release', 'ship'])

      for (const start of closed) expect('rejection' in start ? start.rejection : start.runId).toMatch(bothNamed)

      // The Team turns Release's When Clauses on release.due off, keeping ship.
      yield* run(
        KitmanDb.use(db =>
          db.transaction(tx =>
            Effect.forEach(['release-due', 'candidate-due'], when =>
              setInputDefault(tx, {
                workspaceId,
                teamId: team,
                loop: 'release',
                when,
                values: {},
                off: true,
                userId: ada
              })
            )
          )
        )
      )

      const shown = yield* releaseNow({ preview: true })

      expect(shown.repositories[0]?.blocked).toBeUndefined()
      expect(shown.repositories[0]).toMatchObject({ when: 'release-due', version: '0.15.1', candidate: false })

      const shipped = (yield* releaseNow({ preview: false, confirm: shown.plan })).repositories[0]?.runId

      expect(yield* runRow(shipped)).toMatchObject({ loopId: 'ship', role: 'release', repoBindingId: platform })

      const waiting = yield* releaseNow({ preview: true })

      expect(waiting.repositories[0]?.blocked).toBe(`Release Run ${shipped} of it is still running`)

      yield* settle(shipped, { status: 'deployed', tag: '0.15.1' })
      // It holds none of the Project's merges, so only its Run ties it to the Project.
      yield* run(
        release({
          id: `${id}-r0151`,
          repoBindingId: platform,
          tag: '0.15.1',
          commits: [],
          revision: sha('ship'),
          branch: 'release/0.15',
          hoursAgo: 0,
          runId: shipped ?? ''
        })
      )

      const [repository] = (yield* read(project))?.repositories ?? []

      expect(repository?.latestRun).toMatchObject({ runId: shipped, outcome: 'deployed', failed: false })
      expect(repository?.releases.map(entry => entry.tag)).toContain('0.15.1')
    })
  )

  it.live('shows how up to date Kitman keeps its branches, and which waits for a person', () =>
    Effect.gen(function* () {
      const syncRun = (runId: string) => ({
        id: runId,
        workspaceId,
        teamId: team,
        loopId: 'sync-branch',
        resourceVersion: 1,
        claimable: false,
        status: 'running' as const,
        stateJson: { stepStates: [], resultMetadata: {} },
        triggerJson: { event: 'branch.behind', eventId: runId, occurredAt: hours(1).toISOString(), metadata: {} },
        repoBindingId: platform
      })

      const sync = (branch: string, row: Partial<typeof branchSyncs.$inferInsert>) => ({
        repoBindingId: platform,
        branch,
        workspaceId,
        baseBranch: 'main',
        ...row
      })

      const set = (branch: string, row: Partial<typeof branchSyncs.$inferInsert>) =>
        run(KitmanDb.use(db => db.update(branchSyncs).set(row).where(eq(branchSyncs.branch, branch))))

      const shown = Effect.map(
        read(project),
        delivery => delivery?.repositories.find(entry => entry.repoBindingId === platform)?.branchSyncs
      )

      yield* run(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            yield* db.update(milestones).set({ targetBranch: 'flows' }).where(eq(milestones.id, milestone))
            yield* db.insert(runs).values([syncRun(`${id}-sync-1`), syncRun(`${id}-sync-2`)])
            yield* db.insert(branchSyncs).values([
              sync('release/0.15', { syncedAt: hours(1), requestedAt: hours(2), runId: `${id}-sync-2` }),
              sync('flows', {
                baseBranch: 'release/0.15',
                requestedAt: hours(1),
                runId: `${id}-sync-1`
              }),
              sync('release/0.14', { syncedAt: hours(90) })
            ])
          })
        )
      )

      expect(yield* shown).toEqual([
        { branch: 'flows', baseBranch: 'release/0.15', state: 'syncing', runId: `${id}-sync-1` },
        {
          branch: 'release/0.15',
          baseBranch: 'main',
          state: 'level',
          syncedAt: expect.any(String),
          runId: `${id}-sync-2`
        }
      ])

      yield* run(
        KitmanDb.use(db =>
          db.insert(questions).values({
            id: `${id}-unsettled`,
            workspaceId,
            teamId: team,
            runId: `${id}-sync-1`,
            stepKey: 'unsettled:1',
            waitId: `${id}-unsettled`,
            deferredName: 'ask/unsettled:1',
            prompt: 'Try again?',
            responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
            status: 'open'
          })
        )
      )
      expect((yield* shown)?.[0]).toMatchObject({ branch: 'flows', state: 'asks' })

      const inTeam = (teamId: string) =>
        run(
          KitmanDb.use(db =>
            db
              .update(runs)
              .set({ teamId })
              .where(eq(runs.id, `${id}-sync-1`))
          )
        )

      yield* inTeam(secret)
      expect((yield* shown)?.[0]).toEqual({ branch: 'flows', baseBranch: 'release/0.15', state: 'asks' })
      yield* inTeam(team)

      yield* run(
        KitmanDb.use(db =>
          db
            .update(runs)
            .set({ status: 'completed' })
            .where(eq(runs.id, `${id}-sync-1`))
        )
      )
      yield* set('flows', { leftAt: hours(0), refusal: 'src/a.ts conflicts' })
      expect((yield* shown)?.[0]).toMatchObject({ branch: 'flows', state: 'left', reason: 'src/a.ts conflicts' })
      yield* inTeam(secret)
      expect((yield* shown)?.[0]).toEqual({ branch: 'flows', baseBranch: 'release/0.15', state: 'left' })
      yield* inTeam(team)

      yield* set('flows', { leftAt: null, refusal: 'Its Run ended failed' })
      expect((yield* shown)?.[0]).toMatchObject({ state: 'failed', reason: 'Its Run ended failed' })

      yield* set('flows', { requestedAt: null, refusal: null })
      expect((yield* shown)?.[0]).toMatchObject({ state: 'due' })
    })
  )

  it.live("shows a branch two Missions share on both, and no epic's of a Team the reader may not see", () =>
    Effect.gen(function* () {
      const epics = [
        [`${id}-epic-open`, team, 'PLT', 'epic/open'],
        [`${id}-epic-secret`, secret, 'SEC', 'epic/secret']
      ] as const

      yield* run(
        KitmanDb.use(db =>
          Effect.gen(function* () {
            for (const [taskId, teamId, key, branch] of epics) {
              yield* seedTask(db, { id: taskId, workspaceId, teamId, key, number: 90, title: branch })
              yield* db.update(tasks).set({ missionId: mixed }).where(eq(tasks.id, taskId))
              yield* db.insert(branchSyncs).values({
                repoBindingId: platform,
                branch,
                workspaceId,
                baseBranch: 'main',
                epicTaskId: taskId,
                requestedAt: hours(1),
                refusal: `${branch} conflicts`
              })
            }

            yield* db
              .insert(branchSyncs)
              .values({ repoBindingId: platform, branch: 'release/0.15', workspaceId, baseBranch: 'main' })
              .onConflictDoNothing()
          })
        )
      )

      const shared = (targetBranch: string | null) =>
        run(KitmanDb.use(db => db.update(projects).set({ targetBranch }).where(eq(projects.id, mixed))))

      const branchesOf = (projectId: string) =>
        Effect.map(read(projectId), delivery =>
          delivery?.repositories
            .find(entry => entry.repoBindingId === platform)
            ?.branchSyncs?.map(entry => entry.branch)
        )

      expect(yield* branchesOf(mixed)).toEqual(['epic/open'])
      yield* shared('release/0.15')
      expect(yield* branchesOf(mixed)).toEqual(['epic/open', 'release/0.15'])
      expect(yield* branchesOf(project)).toContain('release/0.15')

      yield* shared(null)
      yield* run(
        KitmanDb.use(db =>
          db
            .update(tasks)
            .set({ missionId: null })
            .where(
              inArray(
                tasks.id,
                epics.map(([taskId]) => taskId)
              )
            )
        )
      )
    })
  )

  it.live('shows the integration branches its plans made and have not delivered, with the base they came from', () =>
    Effect.gen(function* () {
      const planRun = (runId: string, taskId: string, status: 'running' | 'completed', teamId = team) =>
        KitmanDb.use(db =>
          db.insert(runs).values({
            id: runId,
            workspaceId,
            teamId,
            taskId,
            loopId: 'plan',
            resourceVersion: 1,
            claimable: false,
            status,
            // SAFETY: nothing here reads the Run's trigger.
            triggerJson: {} as never,
            // SAFETY: nor its state.
            stateJson: {} as never,
            repoBindingId: platform,
            baseBranch: 'release/0.15',
            baseBranchLayer: 'input'
          })
        )

      const integration = (runId: string, branch: string, baseRevision: string | null) =>
        KitmanDb.use(db =>
          db.insert(runIntegrationBranches).values({
            id: `${runId}-integration`,
            workspaceId,
            runId,
            repoBindingId: platform,
            branch,
            baseBranch: 'release/0.15',
            baseRevision
          })
        )

      yield* run(planRun(`${id}-plan`, `${id}-t3`, 'running'))
      yield* run(integration(`${id}-plan`, 'kitman/PLT-3/integration', sha('base')))
      // A plan whose delivery merged into the target branch has nothing left on its integration branch.
      yield* run(planRun(`${id}-plan-delivered`, `${id}-t6`, 'completed'))
      yield* run(integration(`${id}-plan-delivered`, 'kitman/PLT-6/integration', null))
      yield* run(
        changeRequest({
          id: `${id}-plan-delivery`,
          repoBindingId: platform,
          teamId: team,
          sourceBranch: 'kitman/PLT-6/integration',
          targetBranch: 'release/0.15',
          status: 'merged',
          mergeRevision: sha('plan-delivery')
        })
      )
      // A plan of a Team Ada may not read stays out of sight.
      yield* run(planRun(`${id}-plan-secret`, `${id}-t2`, 'running', secret))
      yield* run(integration(`${id}-plan-secret`, 'kitman/PLT-2/integration', null))

      const [repository] = (yield* read(project))?.repositories ?? []

      expect(repository?.integrationBranches).toEqual([
        {
          branch: 'kitman/PLT-3/integration',
          baseBranch: 'release/0.15',
          baseRevision: sha('base'),
          runId: `${id}-plan`,
          taskKey: 'PLT-3'
        }
      ])
    })
  )

  it.live("offers Release now for a Mission whose Release leaves a hidden Team's work out, and shows none of it", () =>
    Effect.gen(function* () {
      for (const [name, teamId, taskId] of [
        ['shared-seen', team, `${id}-x1`],
        ['shared-hidden', secret, `${id}-x2`]
      ] as const)
        yield* run(
          changeRequest({
            id: `${id}-${name}`,
            repoBindingId: platform,
            teamId,
            sourceBranch: name,
            targetBranch: 'main',
            status: 'merged',
            mergeRevision: sha(name),
            mergedHoursAgo: 0.1,
            taskIds: [taskId]
          })
        )

      const [row, ...others] = yield* releaseStatuses

      expect(others).toEqual([])
      expect(row?.changeRequests.map(({ title }) => title)).toContain(`${id}-shared-seen`)
      expect(row?.changeRequests.map(({ title }) => title)).not.toContain(`${id}-shared-hidden`)
      expect(row?.missions).toContainEqual({ id: mixed, name: 'Shared' })
      expect(offeredMissions(row)).toContain('Shared')
    })
  )

  it.live(
    'offers Release now for work that reached the tagged branch after the latest Release, as Release now ships it',
    () =>
      Effect.gen(function* () {
        const catalog = yield* releasedRepository(
          'catalog',
          ['shipped-epic'],
          [
            ['waiting-task', 'plt-5', 'epic/waiting', 12, [`${id}-p2`]],
            ['waiting-epic', 'epic/waiting', 'main', 5],
            ['own-branch', 'plt-2', 'release/0.15', 20, [`${id}-t2`]],
            ['shipped-task', 'plt-8', 'epic/shipped', 15, [`${id}-p3`]],
            ['shipped-epic', 'epic/shipped', 'main', 14],
            ['undelivered', 'plt-9', 'epic/undelivered', 12, [`${id}-x1`]]
          ]
        )

        const status = statusOf(catalog)
        const row = yield* status

        expect(row?.changeRequests.map(({ title }) => title)).toEqual(
          ['waiting-epic', 'waiting-task', 'own-branch'].map(name => `${catalog}-${name}`)
        )
        expect(row?.projectedStatus.facts).toEqual({ changesWaiting: 3 })
        expect(offeredMissions(row)).toEqual(['Ongoing', 'Release flows'])

        for (const [projectId, keys] of [
          [plain, ['PLT-5']],
          [project, ['PLT-2']]
        ] as const) {
          const plan = yield* releaseNow({ projectId, preview: true })

          expect(plan.repositories.find(entry => entry.repoBindingId === catalog)?.tasks.map(({ key }) => key)).toEqual(
            keys
          )
        }

        yield* run(
          KitmanDb.use(db => db.update(repoBindings).set({ status: 'disabled' }).where(eq(repoBindings.id, catalog)))
        )

        const removed = yield* status

        expect(removed?.missions).toEqual(row?.missions)
        expect(removed?.projectedStatus).not.toHaveProperty('action')
      })
  )

  it.live('counts work merged elsewhere before the latest Release as waiting since its delivery merged', () =>
    Effect.gen(function* () {
      const depot = yield* releasedRepository(
        'depot',
        [],
        [
          ['task', 'plt-5', 'epic/late', 12, [`${id}-p2`]],
          ['epic', 'epic/late', 'main', 5]
        ]
      )

      const row = yield* statusOf(depot)
      const [epic, task] = row?.changeRequests ?? []

      expect([epic?.title, task?.title]).toEqual([`${depot}-epic`, `${depot}-task`])

      const [delivery] = yield* run(
        KitmanDb.use(db =>
          db
            .select({ mergedAt: changeRequests.mergedAt })
            .from(changeRequests)
            .where(eq(changeRequests.id, `${depot}-epic`))
        )
      )

      expect(delivery?.mergedAt).toBeInstanceOf(Date)
      expect(row?.projectedStatus).toMatchObject({
        kind: 'changes-waiting',
        since: delivery?.mergedAt?.toISOString()
      })
    })
  )

  it.live('counts work the latest Release left out on its own branch as waiting since that Release', () =>
    Effect.gen(function* () {
      const kiosk = yield* releasedRepository('kiosk', [], [['own', 'plt-2', 'release/0.15', 20, [`${id}-t2`]]])
      const row = yield* statusOf(kiosk)

      expect(row?.latestRelease?.publishedAt).toBeDefined()
      expect(row?.projectedStatus).toMatchObject({ kind: 'changes-waiting', since: row?.latestRelease?.publishedAt })
    })
  )

  it.live('counts no work as waiting whose delivery the latest Release has, squashed or with no known revision', () =>
    Effect.gen(function* () {
      const squashed = yield* releasedRepository(
        'squashed',
        ['delivery'],
        [
          ['task', 'plt-2', 'release/0.15', 20, [`${id}-t2`]],
          ['delivery', 'release/0.15', 'main', 14]
        ]
      )

      const unknown = yield* releasedRepository(
        'unknown',
        [],
        [
          ['task', 'plt-5', 'epic/unknown', 15, [`${id}-p2`]],
          ['epic', 'epic/unknown', 'main', 14, [], null]
        ]
      )

      for (const repoBindingId of [squashed, unknown])
        expect((yield* statusOf(repoBindingId))?.projectedStatus).toMatchObject({
          kind: 'up-to-date',
          facts: { changesWaiting: 0 }
        })
    })
  )

  it.live('offers every Mission with work waiting in as many statements as one, a private Mission too', () =>
    Effect.gen(function* () {
      const bakery = `${id}-bakery`

      yield* run(binding(bakery, team, 'bakery'))

      const waitingMission = (name: string, number: number, visibility: 'workspace' | 'private') =>
        run(
          Effect.gen(function* () {
            const db = yield* KitmanDb
            const missionId = `${bakery}-${name}`
            const taskId = `${missionId}-task`

            yield* db.insert(projects).values({ id: missionId, workspaceId, name, status: 'active', visibility })

            if (visibility === 'private') yield* db.insert(missionMembers).values({ missionId, userId: ada })
            yield* seedTask(db, {
              id: taskId,
              workspaceId,
              teamId: team,
              key: 'PLT',
              number,
              state: 'Done',
              repoBindingId: bakery
            })
            yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, taskId))
            yield* changeRequest({
              id: `${missionId}-cr`,
              repoBindingId: bakery,
              teamId: team,
              sourceBranch: name,
              targetBranch: 'main',
              status: 'merged',
              mergeRevision: sha(name),
              mergedHoursAgo: 1,
              taskIds: [taskId]
            })
          })
        )

      const counted = Effect.gen(function* () {
        const before = statements
        const row = yield* statusOf(bakery)

        return { offered: offeredMissions(row), sent: statements - before }
      })

      yield* waitingMission('Bread', 100, 'workspace')

      const one = yield* counted

      expect(one.offered).toEqual(['Bread'])

      for (const [index, name] of ['Cake', 'Pie', 'Rolls'].entries())
        yield* waitingMission(name, 101 + index, 'workspace')

      expect(yield* counted).toEqual({ offered: ['Bread', 'Cake', 'Pie', 'Rolls'], sent: one.sent })

      yield* waitingMission('Secret loaf', 110, 'private')

      expect((yield* counted).offered).toEqual(['Bread', 'Cake', 'Pie', 'Rolls', 'Secret loaf'])

      const plan = yield* releaseNow({ projectId: `${bakery}-Secret loaf`, preview: true })

      expect(plan.repositories.map(({ repoBindingId, blocked }) => [repoBindingId, blocked])).toEqual([
        [bakery, undefined]
      ])
    })
  )
})
