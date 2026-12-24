import * as BunServices from '@effect/platform-bun/BunServices'
import {
  KitmanDb,
  KitmanDbLive,
  KitStore,
  KitStoreLive,
  MissionReleases,
  MissionReleasesLive,
  ReleaseTriggers,
  ReleaseTriggersLive,
  TaskEventAdmissionLive,
  updateInputDefault
} from '@kitman/application'
import { createId } from '@kitman/core'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  members,
  organizations,
  releases as releaseRecords,
  repoBindings,
  runs,
  teamDeliverySettings,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { MissionCommands, TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { type TaskId, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { buildKit, type KitBuild } from '@kitman-sh/sdk/build'
import {
  defineLoop,
  loopManifest,
  type ReleaseResult,
  ResolvedReleaseTrigger,
  testLoop,
  type TagVersions
} from '@kitman-sh/sdk/loop'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { loops } from '../kitman.config'

/** What the Release reads of the context Kitman admitted it with. */
const AdmittedContext = Schema.Struct({ releaseTrigger: ResolvedReleaseTrigger })

/** Flow 1 as Kit code: a Team's fork of Release whose When Clauses carry the values its Input Defaults would set. */
const releaseBranchPerProject = defineLoop({
  ...loops.release,
  when: (loops.release.when ?? []).map(clause => {
    if (clause.name === 'milestone') return { ...clause, values: { prerelease: 'rc', deploy: false } }

    if (clause.name === 'mission') return { ...clause, values: { land: true } }

    return clause
  })
})

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `release-flows-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const services = Layer.mergeAll(
  database,
  KitStoreLive.pipe(Layer.provide(database)),
  ReleaseTriggersLive.pipe(Layer.provide(database)),
  MissionReleasesLive.pipe(Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))),
  TasksLive.pipe(Layer.provide(admission))
).pipe(Layer.provideMerge(client))

const runtime = ManagedRuntime.make(services)

type Services = Layer.Success<typeof services>

const run = <A, E>(effect: Effect.Effect<A, E, Services>) => runtime.runPromise(effect)

let built: KitBuild

/** A Workspace with the shipped Kit deployed, a Team that owns one repository, and the person who closes its Tasks. */
const workspace = async (name: string, teamRelease?: typeof loops.release) => {
  const workspaceId = `${id}-${name}`
  const person = UserId.make(`${workspaceId}-ada`)

  // A claim's resource names the repository, so its id stays short and lowercase.
  const repository = `app-${createId()}`
  const actor: Actor = { type: 'human', id: person }
  const now = toDate(wallClockMillis())

  const team = await run(
    Effect.gen(function* () {
      const db = yield* KitmanDb

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })
      yield* db.insert(users).values({ id: person, name: 'Ada', email: `${person}@example.com` })
      yield* db
        .insert(members)
        .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, role: 'owner', createdAt: now })

      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: person, actor })

      yield* db.insert(repoBindings).values({
        id: repository,
        workspaceId,
        teamId: team.id,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: `acme-${id}`,
        name: repository,
        defaultTargetBranch: 'main',
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(teamDeliverySettings).values({ teamId: team.id, workspaceId, defaultRepoBindingId: repository })

      const store = yield* KitStore

      yield* store.deploy({
        workspaceId,
        name: built.name,
        digest: built.digest,
        declarations: built.declarations,
        protocolVersion: built.protocolVersion,
        provenance: { clean: true },
        expectedVersion: null,
        actor: { actorType: 'human', actorId: person, userId: person, workspaceRole: 'owner' }
      })

      if (teamRelease !== undefined) {
        const manifest = yield* loopManifest(teamRelease)

        yield* store.deploy({
          workspaceId,
          teamId: team.id,
          name: `${name}-release`,
          digest: built.digest,
          declarations: {
            loops: built.declarations.loops
              .filter(loop => loop.id === 'release')
              .map(loop => ({ ...loop, ...manifest })),
            agents: {}
          },
          protocolVersion: built.protocolVersion,
          provenance: { clean: true },
          expectedVersion: null,
          actor: { actorType: 'human', actorId: person, userId: person, workspaceRole: 'owner' }
        })
      }

      return team
    })
  )

  /** A Project of that name, and planned version when given, with Milestones First and Second, one Task in each. */
  const project = (missionName: string, plannedVersion?: string) =>
    run(
      Effect.gen(function* () {
        const projects = yield* MissionCommands
        const tasks = yield* TaskCommands
        const created = yield* projects.create({ workspaceId, actor, name: missionName })

        if (plannedVersion !== undefined)
          yield* projects.update({ workspaceId, projectId: created.id, actor, plannedVersion })

        yield* projects.addMilestone({ workspaceId, projectId: created.id, actor, name: 'First' })

        const { milestones } = yield* projects.addMilestone({
          workspaceId,
          projectId: created.id,
          actor,
          name: 'Second'
        })

        const planned = []

        for (const [title, milestone] of [
          ['Faster order totals', milestones[0]],
          ['Fix refund rounding', milestones[1]]
        ] as const) {
          const task = yield* tasks.create({ workspaceId, teamId: team.id, title, origin: { kind: 'manual' }, actor })

          yield* tasks.plan({
            workspaceId,
            taskId: task.id,
            projectId: created.id,
            actor,
            ...(milestone === undefined ? undefined : { milestoneId: milestone.id })
          })
          planned.push(task)
        }

        return { missionId: created.id, tasks: planned }
      })
    )

  const doneState = team.states.find(state => state.name === 'Done')

  if (doneState === undefined) throw new Error('The Team has no Done state')

  const done = (taskId: TaskId) =>
    run(
      Effect.flatMap(TaskCommands, commands =>
        commands.changeState({ workspaceId, taskId, stateId: doneState.id, actor })
      )
    )

  const inputDefault = (
    { missionId, ...scope }: { readonly teamId?: string; readonly missionId?: string },
    when: string,
    values: JsonObject
  ) => {
    const layer = missionId === undefined ? { workspaceId, ...scope } : { workspaceId, ...scope, projectId: missionId }

    return run(
      Effect.flatMap(KitmanDb, db => updateInputDefault(db, layer, { loop: 'release', when, values, userId: person }))
    )
  }

  /** The Release Runs the Kit's When Clauses started, oldest first. */
  const releases = () =>
    run(
      Effect.flatMap(KitmanDb, db =>
        db
          .select({ id: runs.id, input: runs.inputJson, context: runs.contextJson, sources: runs.inputSourcesJson })
          .from(runs)
          .where(eq(runs.workspaceId, workspaceId))
          .orderBy(asc(runs.createdAt), asc(runs.id))
      )
    )

  /** Release now of the Project, previewed and then started as previewed. */
  const releaseNow = (missionId: string) =>
    run(
      Effect.gen(function* () {
        const service = yield* MissionReleases
        const reader = { workspaceId, hiddenTeamIds: new Set<string>() }

        const request = {
          projectId: missionId,
          actor: { actorType: 'human', actorId: person } as const,
          requestedByUserId: person
        }

        const shown = yield* service.release(reader, { ...request, preview: true })

        return yield* service.release(reader, { ...request, preview: false, confirm: shown.plan })
      }).pipe(Effect.provideService(TeamReader, { person }))
    )

  return { workspaceId, team, repository, project, done, inputDefault, releases, releaseNow }
}

/** The shipped Release, run on the Input and context Kitman admitted it with, over a repository tagged 0.13.2. */
const released = async (
  admitted: { readonly input: JsonValue | null; readonly context: unknown } | undefined,
  highestCandidate?: number
) => {
  const tags: TagVersions = {
    revision: 'gated-1',
    previous: { tag: '0.13.2', version: '0.13.2', revision: 'tagged-1' },
    next: { major: '1.0.0', minor: '0.14.0', patch: '0.13.3' },
    series: [{ series: '0.14.0-rc.', ...(highestCandidate === undefined ? undefined : { highest: highestCandidate }) }]
  }

  if (admitted === undefined) throw new Error('No Release started')

  const { repoBindingId } = Schema.decodeSync(loops.release.input)(admitted.input)
  const { releaseTrigger } = Schema.decodeUnknownSync(AdmittedContext)(admitted.context)

  const result = await Effect.runPromise(
    testLoop(loops.release, {
      input: admitted.input,
      context: {
        releaseTrigger,
        repository: {
          repoBinding: {
            id: repoBindingId ?? 'none',
            provider: 'gitlab',
            host: 'code.example',
            owner: 'acme',
            name: 'app'
          },
          defaultBranch: 'main'
        }
      },
      versions: { 'cut/version': tags },
      verifications: { 'gate/verify': { revision: 'gated-1', tree: 't1', passed: true, checks: [] } },
      outputs: { 'notes/draft': { title: 'Release', notes: '- Faster order totals' } },
      answers: { 'approve/ask': 'Approve' },
      children: { 'deploy/deploy': { status: 'deployed', reason: 'deployed', tag: 'any', target: 'production' } },
      activities: {
        artifact: { run: () => Effect.succeed({ artifactId: 'artifact-1' }) },
        release: {
          run: request =>
            Effect.succeed<ReleaseResult>({
              tag: request.tag,
              revision: request.revision ?? 'gated-1',
              url: `https://code.example/acme/app/releases/${request.tag}`
            })
        }
      }
    })
  )

  if (!Exit.isSuccess(result.result)) throw new Error(`Release failed: ${String(result.result.cause)}`)

  return result.result.value
}

contract('the release flows of the guide, deployed with the shipped Kit', () => {
  beforeAll(
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const path = yield* Path.Path

          return yield* buildKit(path.resolve(import.meta.dirname, '..'))
        }).pipe(Effect.provide(BunServices.layer))
      )
        .then(result => void (built = result))
        .then(() =>
          run(
            Effect.flatMap(KitStore, store =>
              Effect.gen(function* () {
                for (const { digest, archive } of built.setupArchives)
                  yield* store.uploadBundle({ digest, bundle: archive })

                yield* store.uploadBundle({ digest: built.digest, bundle: built.bundle })
              })
            )
          )
        ),
    300_000
  )

  afterAll(() => runtime.dispose())

  it('versioned Projects on trunk: a Milestone of a Project planned for 0.14.0 cuts 0.14.0-rc.1, and its close cuts 0.14.0', async () => {
    const { workspaceId, team, project, done, inputDefault, releases } = await workspace('Versioned')

    await run(
      Effect.flatMap(ReleaseTriggers, triggers => triggers.setTeam(workspaceId, team.id, { trigger: 'milestone' }))
    )
    await inputDefault({ teamId: team.id }, 'milestone', { scheme: 'mission-version' })
    await inputDefault({ teamId: team.id }, 'mission', { scheme: 'mission-version' })

    // As the migration leaves a Project project-name released as "0.14.0 - Title".
    const { tasks } = await project('Title', '0.14.0')

    for (const task of tasks) await done(task.id)

    const [milestone, close] = await releases()

    expect(milestone?.input).toMatchObject({
      closesMission: false,
      scheme: 'mission-version',
      releaseScope: { kind: 'milestone', missionName: 'Title', plannedVersion: '0.14.0' }
    })
    expect(close?.input).toMatchObject({
      closesMission: true,
      scheme: 'mission-version',
      releaseScope: { milestoneName: 'Second', plannedVersion: '0.14.0' }
    })

    expect(await released(milestone)).toMatchObject({ tag: '0.14.0-rc.1' })
    expect(await released(close, 1)).toMatchObject({ tag: '0.14.0' })
  }, 60_000)

  it("a release branch per Project: a Milestone's Release takes prerelease and no deploy, and the Project's close lands", async () => {
    const { workspaceId, team, project, done, inputDefault, releases } = await workspace('Branched')

    await run(
      Effect.flatMap(ReleaseTriggers, triggers => triggers.setTeam(workspaceId, team.id, { trigger: 'milestone' }))
    )

    const { missionId, tasks } = await project('Checkout redesign')

    await run(
      Effect.flatMap(ReleaseTriggers, triggers => triggers.setTargetBranch(workspaceId, missionId, 'release/checkout'))
    )
    await inputDefault({ missionId }, 'milestone', { prerelease: 'rc', deploy: false })
    await inputDefault({ missionId }, 'mission', { land: true })

    for (const task of tasks) await done(task.id)

    const [milestone, close] = await releases()

    expect(milestone?.input).toMatchObject({
      closesMission: false,
      branch: 'release/checkout',
      prerelease: 'rc',
      deploy: false
    })
    expect(milestone?.input).not.toHaveProperty('land')
    expect(milestone?.sources).toEqual(
      expect.arrayContaining([{ field: 'prerelease', layer: 'mission', when: 'milestone' }])
    )

    expect(close?.input).toMatchObject({
      closesMission: true,
      branch: 'release/checkout',
      deliversInto: 'main',
      land: true
    })
    expect(close?.input).not.toHaveProperty('prerelease')
    expect(close?.sources).toEqual(expect.arrayContaining([{ field: 'land', layer: 'mission', when: 'mission' }]))
  }, 60_000)

  it("a release branch per Project as Kit code: the fork's When Clause values bind the same, below any Input Default", async () => {
    const { workspaceId, team, project, done, inputDefault, releases } = await workspace(
      'Forked',
      releaseBranchPerProject
    )

    await run(
      Effect.flatMap(ReleaseTriggers, triggers => triggers.setTeam(workspaceId, team.id, { trigger: 'milestone' }))
    )

    const { missionId, tasks } = await project('Checkout redesign')

    await run(
      Effect.flatMap(ReleaseTriggers, triggers => triggers.setTargetBranch(workspaceId, missionId, 'release/checkout'))
    )
    // An Input Default still wins over the Kit's values.
    await inputDefault({ missionId }, 'milestone', { prerelease: 'beta' })

    for (const task of tasks) await done(task.id)

    const [milestone, close] = await releases()

    expect(milestone?.input).toMatchObject({
      closesMission: false,
      branch: 'release/checkout',
      prerelease: 'beta',
      deploy: false
    })
    expect(milestone?.sources).toEqual(expect.arrayContaining([{ field: 'deploy', layer: 'kit' }]))
    expect(close?.input).toMatchObject({ closesMission: true, branch: 'release/checkout', land: true })
    expect(close?.input).not.toHaveProperty('prerelease')
  }, 60_000)

  it('a Release drained by the mission-version cutover starts again through Release now and releases the tag it would have', async () => {
    const { workspaceId, team, repository, project, done, inputDefault, releases, releaseNow } =
      await workspace('Drained')

    await run(
      Effect.flatMap(ReleaseTriggers, triggers => triggers.setTeam(workspaceId, team.id, { trigger: 'mission' }))
    )
    await inputDefault({ teamId: team.id }, 'mission', { scheme: 'mission-version' })

    // As the migration leaves a Project project-name released as "0.14.0 - Title".
    const { missionId, tasks } = await project('Title', '0.14.0')

    for (const task of tasks) await done(task.id)

    const [drained] = await releases()

    if (drained === undefined) throw new Error('No Release started')

    // Admitted before the cutover, it read 0.14.0 from the name, published it, and was canceled by the drain.
    await run(
      Effect.flatMap(KitmanDb, db =>
        Effect.gen(function* () {
          yield* db
            .update(runs)
            .set({
              status: 'canceled',
              notResumableReason: 'Started before the planned version; start it again',
              inputJson: sql`jsonb_set(${runs.inputJson} #- '{releaseScope,plannedVersion}', '{releaseScope,missionName}', '"0.14.0 - Title"') || '{"scheme": "project-name"}'::jsonb`
            })
            .where(eq(runs.id, drained.id))
          yield* db.insert(releaseRecords).values({
            id: `${drained.id}-release`,
            workspaceId,
            teamId: team.id,
            repoBindingId: repository,
            tag: '0.14.0',
            version: '0.14.0',
            prerelease: false,
            revision: 'gated-1',
            branch: 'main',
            source: 'run',
            runId: drained.id,
            state: 'read',
            publishedAt: toDate(wallClockMillis())
          })
        })
      )
    )

    const started = await releaseNow(missionId)

    expect(started.repositories[0]).toMatchObject({ continues: { runId: drained.id, tag: '0.14.0' } })

    const again = (await releases()).find(entry => entry.id === started.repositories[0]?.runId)

    expect(again?.input).toMatchObject({
      scheme: 'mission-version',
      closesMission: true,
      continues: { runId: drained.id, tag: '0.14.0', revision: 'gated-1' }
    })
    expect(await released(again)).toMatchObject({ status: 'deployed', tag: '0.14.0' })
  }, 60_000)
})
