import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { McpPlatformLive } from '@kitman/mcp'
import { MissionProjectedStatus } from '@kitman/tasks/domain'
import { KitmanClient } from '@kitman-sh/sdk'
import type { Project, ProjectCreate } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { codeMode } from './code-mode.test-support'
import { appFor, clientOf, connectionTo, kitmanCli, seeded, served, signIn } from './qa-seed.test-support'

const contract = testPostgresUrl === undefined ? describe.skip : describe

/** A Mission as any read gives it. */
const ReadMission = Schema.Struct({ id: Schema.String, projectedStatus: Schema.toEncoded(MissionProjectedStatus) })

type ReadMission = (typeof ReadMission)['Type']

type Category = 'completed' | 'canceled' | 'duplicate'

/** The seeded QA Workspace with a Mission for each way one is, or is not, ready to complete. */
const seededWorkspace = Effect.gen(function* () {
  const url = yield* scratchDatabaseUrl('mission_status')
  yield* seeded(url)
  const app = yield* appFor(url)
  const cookie = yield* signIn(app, 'qa@kitman.test')
  const owner = clientOf(app, { cookie })
  const workspaceId = (yield* owner.listWorkspaces()).items[0]?.id ?? ''
  const [vision] = (yield* owner.listVisions(workspaceId)).items
  const [listed] = (yield* owner.listTeams(workspaceId)).items
  const team = yield* owner.getTeam(workspaceId, listed?.id ?? '')

  const stateId = (category: Category) => team.states.find(state => state.category === category)?.id ?? ''

  const mission = (name: string, categories: readonly Category[], input: Partial<ProjectCreate> = {}) =>
    Effect.gen(function* () {
      const created = yield* owner.createMission(workspaceId, { name, ...input })

      const tasks = yield* Effect.forEach(categories, (category, index) =>
        owner.createTeamTask(workspaceId, {
          teamId: team.id,
          title: `${name} ${index + 1}`,
          stateId: stateId(category),
          projectId: created.id
        })
      )

      return { id: created.id, taskIds: tasks.map(task => task.id) }
    })

  const ready = yield* mission('Close the beta', ['completed', 'canceled', 'duplicate'])
  yield* owner.updateMission(workspaceId, ready.id, { status: 'active' })

  const reopened = yield* mission('Reopen the beta', ['completed'])
  yield* owner.updateMission(workspaceId, reopened.id, { status: 'active' })

  const canceledGate = yield* mission('Prove the beta', ['canceled', 'completed'])
  yield* owner.updateMission(workspaceId, canceledGate.id, {
    status: 'active',
    gateTaskId: canceledGate.taskIds[0] ?? ''
  })

  const openStateId = team.states.find(state => state.category === 'started')?.id ?? ''

  return {
    app,
    cookie,
    owner,
    workspaceId,
    teamId: team.id,
    visionId: vision?.id ?? '',
    ready,
    reopened,
    canceledGate,
    openStateId
  }
})

contract('Projected status of the seeded Missions', () => {
  const scope = Scope.makeUnsafe()
  let qa: Effect.Success<typeof seededWorkspace>

  beforeAll(
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const services = yield* Layer.buildWithScope(BunServices.layer, scope)

          qa = yield* seededWorkspace.pipe(Scope.provide(scope), Effect.provide(services))
        })
      ),
    300_000
  )

  afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)), 60_000)

  const listed = Effect.suspend(() => Effect.map(qa.owner.listMissions(qa.workspaceId), missions => missions.items))

  const named = (missions: readonly Project[], name: string) =>
    missions.find(mission => mission.name === name)?.projectedStatus

  /** Holds each named read to some of the Missions, every one with the status the Missions list gives it. */
  const expectAgreement = (missions: readonly Project[], reads: Readonly<Record<string, readonly ReadMission[]>>) => {
    for (const [name, items] of Object.entries(reads)) {
      expect([name, items.length]).not.toEqual([name, 0])
      expect([name, items.map(mission => mission.projectedStatus)]).toEqual([
        name,
        items.map(mission => missions.find(({ id }) => id === mission.id)?.projectedStatus)
      ])
    }
  }

  it.effect('says what each Mission is, since when', () =>
    Effect.gen(function* () {
      const missions = yield* listed

      expect(named(missions, 'Explore caching')).toMatchObject({ kind: 'planned', word: 'Planned' })
      expect(named(missions, 'Start dashboard')).toMatchObject({ kind: 'empty', word: 'No Tasks yet' })
      expect(named(missions, 'Pause imports')).toMatchObject({ kind: 'paused', word: 'Paused' })
      expect(named(missions, 'Retire reports')).toMatchObject({ kind: 'canceled', word: 'Canceled' })
      expect(named(missions, 'Reopen exports')).toMatchObject({ kind: 'completed', reason: '1 Task reopened' })
      expect(named(missions, 'Finish indexing')).toMatchObject({
        kind: 'no-update',
        reason: '1 of 1 Task done, 1 waiting for a Release'
      })
      expect(named(missions, 'Close the beta')).toMatchObject({
        kind: 'ready-to-complete',
        reason: '1 Task done',
        action: { kind: 'complete', missionId: qa.ready.id }
      })

      for (const { name, projectedStatus } of missions)
        expect([name, projectedStatus.since]).toEqual([name, expect.any(String)])
    })
  )

  it.effect('gives a Mission the same projection in every API read of it', () =>
    Effect.gen(function* () {
      const { owner, workspaceId, visionId } = qa
      const missions = yield* listed

      expectAgreement(missions, {
        mission: yield* Effect.forEach(missions, ({ id }) => owner.getMission(workspaceId, id)),
        visions: (yield* owner.listVisions(workspaceId)).items.flatMap(vision => vision.projects),
        vision: (yield* owner.getVision(workspaceId, visionId)).projects
      })
    })
  )

  it.live(
    'gives a Mission the same projection in kitman mission show --json',
    () =>
      Effect.gen(function* () {
        const missions = yield* listed
        const server = yield* served(qa.app, qa.cookie)
        const kitman = yield* kitmanCli(`http://127.0.0.1:${server.port}`, qa.workspaceId, qa.teamId)

        const shown = yield* Effect.forEach(['Close the beta', 'Speed up search'], name =>
          Effect.flatMap(
            kitman('mission', 'show', name, '--json'),
            Schema.decodeUnknownEffect(Schema.fromJsonString(ReadMission))
          )
        )

        expectAgreement(missions, { shown })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    120_000
  )

  it.live(
    'gives a Mission the same projection in every MCP Code Mode read of it',
    () =>
      Effect.gen(function* () {
        const { app, cookie, workspaceId, visionId, ready } = qa
        const missions = yield* listed
        const execute = yield* codeMode(new KitmanClient(connectionTo(app, { cookie })))

        const answer = yield* execute(`async ({ kitman }) => {
          const { workspaceId, visionId, missionId } = ${encodeJsonStringSync({ workspaceId, visionId, missionId: ready.id })}
          const shown = missions => missions.map(({ id, projectedStatus }) => ({ id, projectedStatus }))
          const answered = async call => {
            const { ok, data, error } = await call
            if (!ok) throw new Error(error.message)
            return data
          }

          return {
            list: shown((await answered(kitman.missions.list({ workspaceId }))).items),
            get: shown([await answered(kitman.missions.get({ workspaceId, missionId }))]),
            visions: shown((await answered(kitman.visions.list({ workspaceId }))).items.flatMap(vision => vision.projects)),
            vision: shown((await answered(kitman.visions.get({ workspaceId, visionId }))).projects)
          }
        }`)

        const { result } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ result: Schema.Record(Schema.String, Schema.Array(ReadMission)) })
        )(answer)

        expect(Object.keys(result)).toHaveLength(4)
        expectAgreement(missions, result)
      }).pipe(Effect.scoped, Effect.provide(McpPlatformLive)),
    120_000
  )

  it.live('records when a reopened Task, and then a resume, moves a ready Mission into its health', () =>
    Effect.gen(function* () {
      const { owner, workspaceId, reopened, openStateId } = qa
      const read = Effect.map(owner.getMission(workspaceId, reopened.id), mission => mission.projectedStatus)
      const at = (status: ReadMission['projectedStatus']) => Date.parse(status.since ?? '')
      const before = yield* read

      expect(before).toMatchObject({ kind: 'ready-to-complete' })

      const task = yield* owner.getTeamTask(workspaceId, reopened.taskIds[0] ?? '')
      yield* owner.changeTeamTaskState(workspaceId, task.id, { stateId: openStateId })
      const open = yield* read

      expect(open).toMatchObject({ kind: 'no-update', reason: '0 of 1 Task done' })
      expect(at(open)).toBeGreaterThan(at(before))

      yield* owner.updateMission(workspaceId, reopened.id, { status: 'paused' })
      const paused = yield* read
      yield* owner.updateMission(workspaceId, reopened.id, { status: 'active' })
      const resumed = yield* read

      expect(paused.kind).toBe('paused')
      expect(resumed.kind).toBe('no-update')
      expect(at(paused)).toBeGreaterThan(at(open))
      expect(at(resumed)).toBeGreaterThan(at(paused))
    })
  )

  it.effect('offers Complete exactly where completing a gated Mission is accepted', () =>
    Effect.gen(function* () {
      const { owner, workspaceId, ready, canceledGate } = qa
      const missions = yield* listed
      const offering = missions.filter(mission => mission.projectedStatus.action?.kind === 'complete')

      expect(offering.map(mission => mission.id)).toContain(ready.id)
      expect(missions.find(mission => mission.id === canceledGate.id)?.projectedStatus).not.toHaveProperty('action')
      expect(
        yield* Effect.flip(owner.updateMission(workspaceId, canceledGate.id, { status: 'completed' }))
      ).toMatchObject({ status: 409, code: 'MissionNotDone' })

      for (const { id } of offering)
        expect((yield* owner.updateMission(workspaceId, id, { status: 'completed' })).projectedStatus).toMatchObject({
          kind: 'completed',
          word: 'Done'
        })
    })
  )
})
