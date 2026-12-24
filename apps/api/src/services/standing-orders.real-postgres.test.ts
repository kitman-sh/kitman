import { createId, type RunContext } from '@kitman/core'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import {
  contextPacks,
  members,
  memories,
  missionMembers,
  missions,
  organizations,
  runs,
  tasks,
  teamMembers,
  teams,
  users,
  visions
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { Notifications } from '@kitman/tasks/application'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { BetterAuthLive } from '../auth/auth'
import { AppConfig } from '../infra/config'
import { Db, DbLive } from '../infra/db'
import { silentNotifications } from '../notifications.test-support'
import { AuditServiceLive } from './audit.service'
import { ContextPackService, ContextPackServiceLive } from './context-pack.service'
import { ForgeContentAccessLive } from './forge-content-access.service'
import { LiveEventServiceLive } from './live-event.service'
import { createLiveEventFanoutRuntime, LiveEventFanoutService } from './live-event-fanout.service'
import { WorkspaceAccessServiceLive } from './workspace-access.service'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const id = `so-${wallClockMillis().toString(36)}-${createId().slice(0, 8)}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

/** A Team the whole Workspace reads. */
const openTeamId = `${id}-open-team`

const visionId = `${id}-vision`

const missionId = `${id}-mission`

const privateMissionId = `${id}-private-mission`

const missionTaskId = `${id}-mission-task`

const privateTaskId = `${id}-private-task`

const looseTaskId = `${id}-loose-task`

/** A Task outside any Mission that a Run started for a Mission, and a Child Run, work on. */
const planTaskId = `${id}-plan-task`

const childTaskId = `${id}-child-task`

const person = (name: string): ActorContext => ({
  actorType: 'human',
  actorId: `${id}-${name}`,
  userId: `${id}-${name}`,
  credentialType: 'human_session'
})

/** The Delivery Owner, who alone can see the private Mission. */
const owner = person('owner')

const teammate = person('teammate')

const database = DbLive.pipe(
  Layer.provide(kitmanPgClientLayer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') }))
)

const config = Layer.succeed(
  AppConfig,
  AppConfig.of({
    postgresUrl: Redacted.make(postgresUrl ?? 'postgres://unused'),
    betterAuthSecret: Redacted.make(testBetterAuthSecret),
    betterAuthUrl: 'http://localhost:3000',
    cliOauthClientId: 'kitman-cli',
    corsOrigins: [],
    port: 3000
  })
)

const access = WorkspaceAccessServiceLive.pipe(
  Layer.provide(Layer.mergeAll(database, BetterAuthLive.pipe(Layer.provide(config))))
)

const fanout = Layer.effect(
  LiveEventFanoutService,
  Effect.acquireRelease(
    createLiveEventFanoutRuntime({ connectionString: postgresUrl ?? 'postgres://unused' }),
    runtime => runtime.dispose()
  ).pipe(Effect.map(runtime => LiveEventFanoutService.of(runtime)))
)

const dependencies = Layer.mergeAll(
  database,
  access,
  LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(database, access, fanout))),
  AuditServiceLive.pipe(Layer.provide(database)),
  ForgeContentAccessLive.pipe(Layer.provide(access)),
  Layer.succeed(Notifications, silentNotifications)
)

const runtime = ManagedRuntime.make(Layer.merge(dependencies, ContextPackServiceLive.pipe(Layer.provide(dependencies))))

const remembered = [
  ['vision', visionId, 'Ship small.'],
  ['mission', missionId, 'Keep the API stable.'],
  ['mission', privateMissionId, 'Talk to no press.']
] as const

const context = (fields: Partial<RunContext>): RunContext => ({
  branch: 'main',
  startedBy: { kind: 'person', userId: owner.actorId, attended: true },
  releaseTrigger: { trigger: 'merge', layer: 'workspace' },
  ...fields
})

const run = (
  runId: string,
  fields: { taskId?: string; parentRunId?: string; context?: RunContext; teamId?: string | null }
) => ({
  id: runId,
  workspaceId,
  teamId: fields.teamId === undefined ? teamId : fields.teamId,
  loopId: 'build',
  resourceVersion: 1,
  claimable: false,
  status: 'running' as const,
  triggerJson: { event: 'manual.requested', eventId: runId, occurredAt: '2026-01-01T00:00:00.000Z', metadata: {} },
  stateJson: { stepStates: [], resultMetadata: {} },
  taskId: fields.taskId ?? null,
  parentRunId: fields.parentRunId ?? null,
  contextJson: fields.context ?? context({})
})

const runIds = {
  task: `${id}-run-task`,
  mission: `${id}-run-mission`,
  child: `${id}-run-child`,
  privateTask: `${id}-run-private`,
  privateOpenTeam: `${id}-run-private-open-team`,
  privateNoTeam: `${id}-run-private-no-team`,
  privateUnderOpen: `${id}-run-private-under-open`,
  loose: `${id}-run-loose`
}

const pack = (taskId: string, runId: string) =>
  runtime.runPromise(
    ContextPackService.use(packs => packs.generate(owner, taskId, { mode: 'implementation' }, { runId }))
  )

/** What every stored pack of the Task holds, which whoever reads the Task reads. */
const storedPacks = (taskId: string) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const db = yield* Db

      return yield* db
        .select({ markdown: contextPacks.contentMarkdown })
        .from(contextPacks)
        .where(eq(contextPacks.taskId, taskId))
    })
  )

contract("A Run's standing orders from its Mission and Vision on real PostgreSQL", () => {
  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = yield* currentDate

        yield* db.insert(users).values(
          [owner, teammate].map(actor => ({
            id: actor.actorId,
            name: actor.actorId,
            email: `${actor.actorId}@example.test`
          }))
        )
        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: 'Workspace', slug: workspaceId, createdAt: now })
        yield* db.insert(members).values(
          [owner, teammate].map(actor => ({
            id: `${actor.actorId}-membership`,
            organizationId: workspaceId,
            userId: actor.actorId,
            role: 'member',
            createdAt: now
          }))
        )
        yield* seedTeam(db, { workspaceId, teamId, key: 'SO' })
        yield* seedTeam(db, { workspaceId, teamId: openTeamId, key: 'SOO' })
        yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, teamId))
        yield* db.insert(teamMembers).values(
          [owner, teammate].map(actor => ({
            id: `${actor.actorId}-team`,
            teamId,
            userId: actor.actorId,
            createdAt: now
          }))
        )
        yield* db.insert(visions).values({ id: visionId, workspaceId, name: 'Calm delivery', status: 'active' })
        yield* db.insert(missions).values([
          { id: missionId, workspaceId, name: 'Stable API', status: 'active', visionId },
          { id: privateMissionId, workspaceId, name: 'Secret launch', status: 'active', visibility: 'private' }
        ])
        yield* db.insert(missionMembers).values({ missionId: privateMissionId, userId: owner.actorId })
        yield* seedTask(db, { id: missionTaskId, workspaceId, teamId, key: 'SO', number: 1 })
        yield* seedTask(db, { id: privateTaskId, workspaceId, teamId, key: 'SO', number: 2 })
        yield* seedTask(db, { id: looseTaskId, workspaceId, teamId, key: 'SO', number: 3 })
        yield* seedTask(db, { id: planTaskId, workspaceId, teamId, key: 'SO', number: 4 })
        yield* seedTask(db, { id: childTaskId, workspaceId, teamId, key: 'SO', number: 5 })
        yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, missionTaskId))
        yield* db.update(tasks).set({ missionId: privateMissionId }).where(eq(tasks.id, privateTaskId))
        yield* db.insert(memories).values(
          remembered.map(([scopeType, scopeId, content], index) => ({
            id: `${id}-memory-${index}`,
            workspaceId,
            scopeType,
            scopeId,
            content,
            status: 'accepted',
            createdByActorType: 'human',
            createdByActorId: owner.actorId
          }))
        )
        yield* db.insert(memories).values({
          id: `${id}-memory-proposed`,
          workspaceId,
          scopeType: 'vision',
          scopeId: visionId,
          content: 'Not yet agreed.',
          status: 'proposed',
          createdByActorType: 'human',
          createdByActorId: owner.actorId
        })
        yield* db
          .insert(runs)
          .values([
            run(runIds.task, { taskId: missionTaskId }),
            run(runIds.mission, { taskId: planTaskId, context: context({ mission: { id: missionId } }) }),
            run(runIds.child, { taskId: childTaskId, parentRunId: runIds.mission }),
            run(runIds.privateTask, { taskId: privateTaskId }),
            run(runIds.privateOpenTeam, { taskId: privateTaskId, teamId: openTeamId }),
            run(runIds.privateNoTeam, { taskId: privateTaskId, teamId: null }),
            run(runIds.privateUnderOpen, { taskId: privateTaskId, parentRunId: runIds.privateOpenTeam }),
            run(runIds.loose, { taskId: looseTaskId })
          ])
      })
    )
  )

  afterAll(() => runtime.dispose())

  it.live("gives a Run with a Task in a Mission the Mission's and its Vision's accepted Memory, Mission first", () =>
    Effect.gen(function* () {
      const { contentMarkdown } = yield* Effect.promise(() => pack(missionTaskId, runIds.task))

      expect(contentMarkdown).toContain(
        '## Standing orders for Stable API\n- Keep the API stable.\n\n## Standing orders for Calm delivery\n- Ship small.\n\n## Workspace Memory'
      )
      expect(contentMarkdown).not.toContain('Not yet agreed.')

      // The stored pack, which anyone reading the Task reads, holds none of them.
      const stored = yield* Effect.promise(() => storedPacks(missionTaskId))

      expect(stored.length).toBeGreaterThan(0)
      expect(stored.map(({ markdown }) => markdown).join('\n')).not.toContain('Standing orders')
    })
  )

  it.live(
    "gives a Run whose Run Context has a mission that Mission's and its Vision's Memory, and its Child Run with a Task of its own the same",
    () =>
      Effect.gen(function* () {
        const both =
          '## Standing orders for Stable API\n- Keep the API stable.\n\n## Standing orders for Calm delivery\n- Ship small.'

        expect((yield* Effect.promise(() => pack(planTaskId, runIds.mission))).contentMarkdown).toContain(both)
        expect((yield* Effect.promise(() => pack(childTaskId, runIds.child))).contentMarkdown).toContain(both)
      })
  )

  it.live('gives a Run of a Team no Memory of a private Mission until every member of the Team can see it', () =>
    Effect.gen(function* () {
      const before = yield* Effect.promise(() => pack(privateTaskId, runIds.privateTask))

      expect(before.contentMarkdown).not.toContain('Talk to no press.')
      expect(before.contentMarkdown).not.toContain('Secret launch')

      yield* Effect.promise(() =>
        runtime.runPromise(
          Effect.gen(function* () {
            const db = yield* Db

            yield* db.insert(missionMembers).values({ missionId: privateMissionId, userId: teammate.actorId })
          })
        )
      )

      const after = yield* Effect.promise(() => pack(privateTaskId, runIds.privateTask))

      expect(after.contentMarkdown).toContain('## Standing orders for Secret launch\n- Talk to no press.')

      // Every person of the Workspace sees it now, yet a Team, or a Run with none, that the whole Workspace reads is
      // read by its autonomous agents too; so is a Child Run whose Output rises to such a Run.
      for (const runId of [runIds.privateOpenTeam, runIds.privateNoTeam, runIds.privateUnderOpen]) {
        const { contentMarkdown } = yield* Effect.promise(() => pack(privateTaskId, runId))

        expect(contentMarkdown).not.toContain('Talk to no press.')
      }

      expect(
        (yield* Effect.promise(() => storedPacks(privateTaskId))).map(({ markdown }) => markdown).join('\n')
      ).not.toContain('Talk to no press.')
    })
  )

  it.live('gives a Run outside any Mission no Mission or Vision Memory', () =>
    Effect.gen(function* () {
      const { contentMarkdown } = yield* Effect.promise(() => pack(looseTaskId, runIds.loose))

      expect(contentMarkdown).not.toContain('Standing orders')
      expect(contentMarkdown).not.toContain('Ship small.')
      expect(contentMarkdown).not.toContain('Keep the API stable.')
    })
  )
})
