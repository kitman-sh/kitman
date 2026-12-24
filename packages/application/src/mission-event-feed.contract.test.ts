import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@effect/vitest'
import type { EntityId } from '@kitman/core'
import type { JsonObject } from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  members,
  missionMembers,
  missions,
  organizations,
  releases,
  repoBindings,
  runners,
  runs,
  teams,
  users,
  visions
} from '@kitman/db'
import { entityRefsOf } from '@kitman/db/entity-refs'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seededStateId, seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { KitmanDb } from './db'
import { storeEventIn } from './event.service'
import { recordingKitmanDb, type Statement } from './loop-runs-benchmark.test-support'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { taskEvent } from './task-event-envelope'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = 'ws'

const missionId = 'mission-1'

const at = toDate('2026-12-20T10:00:00.000Z')

/** Tasks of the open Team, each moved once, so a page holds 50 Events of 50 Tasks. */
const moved = 60

contract("A Mission's activity", () => {
  const statements: Statement[] = []

  const database = Layer.merge(
    recordingKitmanDb(statement => {
      statements.push(statement)
    }),
    TasksLive
  ).pipe(Layer.provideMerge(scratchDatabase('mission-activity')))

  const runtime = ManagedRuntime.make(Layer.provideMerge(ProgramRunStoreLive, database))

  const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(
    effect: Effect.Effect<A, E, R>
  ) => runtime.runPromise(effect)

  let recorded = 0

  /** Records an Event about `mission` as its writer does, with `data` as its payload. */
  const record = (
    eventType: string,
    teamId: string | undefined,
    data: JsonObject & { readonly taskId?: string },
    mission = missionId
  ) =>
    Effect.gen(function* () {
      const kitman = yield* KitmanDb

      recorded += 1

      yield* storeEventIn(
        kitman,
        taskEvent({
          id: `event-${recorded}`,
          workspaceId,
          ...(teamId === undefined ? undefined : { teamId }),
          taskId: data.taskId ?? 'task-1',
          eventType,
          aggregateVersion: recorded,
          data,
          deduplicationScope: 'task_event',
          at,
          correlation: { missionId: mission }
        })
      )
    })

  const seed = Effect.gen(function* () {
    const kitman = yield* KitmanDb

    yield* kitman.insert(organizations).values({ id: workspaceId, name: 'WS', slug: 'ws', createdAt: at })

    for (const [person, name] of [
      ['ada', 'Ada'],
      ['bob', 'Bob'],
      ['gone', 'Gone']
    ] as const) {
      yield* kitman.insert(users).values({ id: person, name, email: `${person}@example.com` })

      if (person !== 'gone')
        yield* kitman.insert(members).values({
          id: `${person}-member`,
          organizationId: workspaceId,
          userId: person,
          role: 'member',
          createdAt: at
        })
    }

    yield* seedTeam(kitman, { workspaceId, teamId: 'open', key: 'OPEN' })
    yield* seedTeam(kitman, { workspaceId, teamId: 'secret', key: 'SEC' })
    yield* kitman.update(teams).set({ visibility: 'private' }).where(eq(teams.id, 'secret'))
    yield* kitman
      .insert(visions)
      .values({ id: 'vision-1', workspaceId, name: 'Fast', ownerId: 'ada', status: 'active' })
    yield* kitman.insert(missions).values([
      { id: missionId, workspaceId, name: 'Speed up search', status: 'active', leadId: 'ada', visibility: 'workspace' },
      { id: 'secret-mission', workspaceId, name: 'Secret', status: 'active', leadId: 'ada', visibility: 'private' }
    ])
    yield* kitman.insert(missionMembers).values({ missionId: 'secret-mission', userId: 'ada' })
    yield* seedTask(kitman, { id: 'secret-task', workspaceId, teamId: 'secret', key: 'SEC', number: 1 })

    yield* kitman.insert(repoBindings).values({
      id: 'repository-1',
      workspaceId,
      teamId: 'open',
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      name: 'search',
      defaultTargetBranch: 'main',
      createdAt: at,
      updatedAt: at
    })
    yield* kitman.insert(releases).values({
      id: 'release-1',
      workspaceId,
      teamId: 'open',
      repoBindingId: 'repository-1',
      tag: '1.0.0',
      version: '1.0.0',
      prerelease: false,
      branch: 'main',
      source: 'run',
      state: 'read',
      publishedAt: at
    })
    yield* kitman.insert(agentHosts).values({ id: 'host-1', createdAt: at, updatedAt: at })
    yield* kitman.insert(agents).values(
      ['agent-1', 'agent-2'].map(id => ({
        id,
        name: 'runner',
        hostId: 'host-1',
        mode: 'autonomous',
        publicKey: '{}',
        createdAt: at,
        updatedAt: at
      }))
    )

    for (const { ownerUserId, ...runner } of [
      { id: 'runner-1', name: 'build-box', agentIdentityId: 'agent-1', ownerUserId: undefined },
      { id: 'personal-runner', name: "ada's laptop", agentIdentityId: 'agent-2', ownerUserId: 'ada' }
    ])
      yield* kitman.insert(runners).values({
        ...runner,
        workspaceId,
        scopeKind: ownerUserId === undefined ? 'workspace' : 'personal',
        ...(ownerUserId === undefined ? undefined : { ownerUserId }),
        teamAccessMode: 'all',
        status: 'active',
        capabilitiesJson: {
          harnesses: [],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: [],
          resourceLimits: {}
        },
        lastHeartbeatAt: at,
        createdAt: at,
        updatedAt: at
      })

    for (let number = 1; number <= moved; number++) {
      yield* seedTask(kitman, {
        id: `task-${number}`,
        workspaceId,
        teamId: 'open',
        key: 'OPEN',
        number,
        title: `Task number ${number}`
      })
      yield* record('task.state_changed', 'open', {
        taskId: `task-${number}`,
        fromStateId: seededStateId('open', 'Backlog'),
        toStateId: seededStateId('open', 'Ready for agents')
      })
    }

    yield* kitman.insert(runs).values({
      id: 'run-1',
      workspaceId,
      teamId: 'open',
      taskId: 'task-1',
      loopId: 'build',
      resourceVersion: 1,
      status: 'running',
      claimable: false,
      triggerJson: { event: 'manual.requested', eventId: 'run-1-event', occurredAt: at.toISOString(), metadata: {} },
      stateJson: { stepStates: [], resultMetadata: {} },
      createdAt: at,
      updatedAt: at
    })
    yield* record('mission.lead_changed', undefined, { missionId, from: 'gone', to: 'bob' })
    yield* record('task.state_changed', 'secret', { taskId: 'secret-task' })
    yield* record('milestone.closed', 'secret', { missionId })
  })

  beforeAll(() => run(seed), 120_000)

  beforeEach(() => {
    statements.length = 0
  })

  afterAll(() => runtime.dispose())

  const activity = (person: string, page: { readonly cursor?: string; readonly limit?: number } = {}, id = missionId) =>
    Effect.flatMap(ProgramRunStore, store => store.missionActivity({ workspaceId, missionId: id, ...page })).pipe(
      Effect.provideService(TeamReader, { person })
    )

  it('names the Task by key and title and both Workflow States on a task.state_changed Event', () =>
    run(
      Effect.gen(function* () {
        const { items } = yield* activity('bob', { limit: 2 })

        expect(items[1]).toMatchObject({
          type: 'task.state_changed',
          data: { taskId: 'task-60' },
          refs: expect.arrayContaining([
            { id: 'task-60', kind: 'task', key: 'OPEN-60', name: 'Task number 60' },
            { id: seededStateId('open', 'Backlog'), kind: 'workflow_state', name: 'Backlog' },
            { id: seededStateId('open', 'Ready for agents'), kind: 'workflow_state', name: 'Ready for agents' }
          ])
        })
      })
    ))

  it('names a person who left the Workspace as hidden', () =>
    run(
      Effect.gen(function* () {
        const { items } = yield* activity('bob', { limit: 1 })

        expect(items[0]).toMatchObject({
          type: 'mission.lead_changed',
          refs: expect.arrayContaining([
            { id: missionId, kind: 'mission', name: 'Speed up search' },
            { id: 'gone', kind: 'person', name: null, hidden: true },
            { id: 'bob', kind: 'person', name: 'Bob' }
          ])
        })
      })
    ))

  it("pages newest first to its end, past the Events of a private Team its reader isn't in", () =>
    run(
      Effect.gen(function* () {
        const first = yield* activity('bob', { limit: 40 })
        const rest = yield* activity('bob', { limit: 40, cursor: first.nextCursor ?? '' })
        const ids = [...first.items, ...rest.items].map(item => item.data.taskId ?? item.type)

        expect(first.items).toHaveLength(40)
        expect(rest.nextCursor).toBeUndefined()
        expect(ids).toEqual([
          'mission.lead_changed',
          ...Array.from({ length: moved }, (_, index) => `task-${moved - index}`)
        ])
      })
    ))

  it('refuses a cursor it did not give, and does not find a Mission its reader may not see', () =>
    run(
      Effect.gen(function* () {
        expect(yield* Effect.flip(activity('bob', { cursor: 'task-1' }))).toMatchObject({ code: 'invalid_cursor' })
        expect(yield* Effect.flip(activity('bob', {}, 'secret-mission'))).toMatchObject({
          message: 'Mission not found'
        })
        expect((yield* activity('ada', {}, 'secret-mission')).items).toEqual([])
      })
    ))

  it('reads the names of a page of 50 Events with at most one query per kind', () =>
    run(
      Effect.gen(function* () {
        const named = (sent: readonly Statement[], table: string) =>
          sent.filter(({ query }) => query.includes(`from "${table}"`)).length

        const { items } = yield* activity('bob', { limit: 50 })
        const ofFifty = [...statements]

        statements.length = 0
        yield* activity('bob', { limit: 2 })

        expect(items).toHaveLength(50)
        expect(new Set(items.flatMap(item => item.refs).map(ref => ref.kind))).toEqual(
          new Set(['task', 'workflow_state', 'mission', 'person'])
        )
        expect(named(ofFifty, 'workflow_states')).toBe(1)
        expect(named(ofFifty, 'users')).toBe(1)
        expect(ofFifty).toHaveLength(statements.length)
      })
    ))

  it('names every kind with one query each, however many ids it has', () =>
    run(
      Effect.gen(function* () {
        const ids: readonly EntityId[] = [
          { kind: 'person', id: 'ada' },
          { kind: 'person', id: 'bob' },
          { kind: 'agent', id: 'agent-1' },
          { kind: 'task', id: 'task-1' },
          { kind: 'task', id: 'secret-task' },
          { kind: 'mission', id: missionId },
          { kind: 'vision', id: 'vision-1' },
          { kind: 'workflow_state', id: seededStateId('open', 'Done') },
          { kind: 'runner', id: 'runner-1' },
          { kind: 'runner', id: 'personal-runner' },
          { kind: 'run', id: 'run-1' },
          { kind: 'release', id: 'release-1' }
        ]

        const refsFor = (person: string) =>
          Effect.gen(function* () {
            const refs = yield* entityRefsOf(yield* KitmanDb, ids, { workspaceId, reader: { person } })

            return refs(ids)
          })

        const seen = yield* refsFor('bob')

        expect(statements).toHaveLength(9)
        expect(seen).toEqual([
          { kind: 'person', id: 'ada', name: 'Ada' },
          { kind: 'person', id: 'bob', name: 'Bob' },
          { kind: 'agent', id: 'agent-1', name: 'build-box' },
          { kind: 'task', id: 'task-1', key: 'OPEN-1', name: 'Task number 1' },
          { kind: 'task', id: 'secret-task', name: null, hidden: true },
          { kind: 'mission', id: missionId, name: 'Speed up search' },
          { kind: 'vision', id: 'vision-1', name: 'Fast' },
          { kind: 'workflow_state', id: seededStateId('open', 'Done'), name: 'Done' },
          { kind: 'runner', id: 'runner-1', name: 'build-box' },
          { kind: 'runner', id: 'personal-runner', name: null, hidden: true },
          { kind: 'run', id: 'run-1', name: 'build', taskKey: 'OPEN-1' },
          { kind: 'release', id: 'release-1', name: '1.0.0' }
        ])
        expect((yield* refsFor('ada')).find(ref => ref.id === 'personal-runner')?.name).toBe("ada's laptop")
      })
    ))
})
