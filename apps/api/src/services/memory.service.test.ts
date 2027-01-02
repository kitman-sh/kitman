import { toDate } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import * as Cause from 'effect/Cause'
import { LiveEventTypes, type LiveEvent, type Memory } from '@kitman/core'
import { members, memories, teams, tasks } from '@kitman/db'
import { Notifications } from '@kitman/tasks/application'
import { silentNotifications } from '../notifications.test-support'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { assert, describe, expect, test, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import { Db } from '../infra/db'
import { AuditService, type AuditServiceValue } from './audit.service'
import { LiveEventService, type LiveEventServiceValue } from './live-event.service'
import { MemoryService, MemoryServiceLive, assertMemoryTransition, reviewerUserIdForActor } from './memory.service'
import { WorkspaceAccessService } from './workspace-access.service'
import { taskRowFixture } from '../test/task-fixtures'

type AuditRecord = Parameters<AuditServiceValue['record']>[0]

function createLiveEventService<DbType>(db: DbType, events: LiveEvent[]): LiveEventServiceValue {
  const append = (event: LiveEvent) =>
    Effect.sync(() => {
      const liveEvent = event
      events.push(liveEvent)

      return liveEvent
    })

  const appendMany = (batch: readonly LiveEvent[]) => Effect.forEach(batch, append, { concurrency: 1 })

  return {
    append,
    replay: () => Effect.fail(new TestFailure({ message: 'not used' })),
    // SAFETY: test double; only the members this test exercises are provided.
    withTransaction: operation => operation({ db: db as never, append, appendMany })
  }
}

const humanActor: ActorContext = { actorType: 'human', actorId: 'user-1', userId: 'user-1' }

const delegatedActor: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  toolName: 'OpenCode'
}

const autonomousAgent: ActorContext = { actorType: 'agent', actorId: 'agent-1', agentId: 'agent-1' }

type TeamRow = { readonly id: string; readonly workspaceId: string; readonly name: string }

const teamRow = (overrides: Partial<TeamRow> = {}): TeamRow => ({
  id: 'team-1',
  workspaceId: 'ws_1',
  name: 'Team One',
  ...overrides
})

const taskRow = (overrides: Partial<typeof tasks.$inferSelect> = {}): typeof tasks.$inferSelect =>
  taskRowFixture({
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    title: 'Wire Memory',
    description: null,
    acceptanceCriteriaJson: [],
    createdAt: toDate(0),
    updatedAt: toDate(0),
    ...overrides
  })

const memoryRow = (overrides: Partial<typeof memories.$inferSelect> = {}): typeof memories.$inferSelect => ({
  id: 'memory-1',
  workspaceId: 'ws_1',
  scopeType: 'team',
  scopeId: 'team-1',
  kind: 'rule',
  content: 'Use the team vocabulary.',
  status: 'proposed',
  confidence: 'medium',
  sourceType: 'user',
  sourceId: null,
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  approvedByUserId: null,
  search: '',
  createdAt: toDate(0),
  updatedAt: toDate(0),
  ...overrides
})

function createDb(input: {
  readonly teams?: readonly TeamRow[]
  readonly tasks?: readonly (typeof tasks.$inferSelect)[]
  readonly memories?: readonly (typeof memories.$inferSelect)[]
  readonly listedMemories?: readonly (typeof memories.$inferSelect)[]
  readonly selectCalls?: number[]
  readonly updatedMemory?: typeof memories.$inferSelect
  readonly insertedMemories?: (typeof memories.$inferInsert)[]
  /** Rows written by insert become readable by later selects. */
  readonly storedMemories?: (typeof memories.$inferSelect)[]
  /** The Workspace's owners and admins. */
  readonly reviewers?: readonly { readonly userId: string }[]
}) {
  const rowsFor = <TableType>(table: TableType) => {
    if (table === members) return [...(input.reviewers ?? [])]

    if (table === teams) return [...(input.teams ?? [])]

    if (table === tasks) return [...(input.tasks ?? [])]

    if (table === memories) return [...(input.storedMemories ?? input.memories ?? [])]

    return []
  }

  const db = {
    select: () => {
      input.selectCalls?.push(1)

      return {
        from: <TableType>(table: TableType) => ({
          where: () =>
            Object.assign(Effect.succeed(rowsFor(table)), {
              limit: (limit: number) =>
                Effect.succeed(
                  (table === memories ? (input.listedMemories ?? rowsFor(table)) : rowsFor(table)).slice(0, limit)
                ),
              orderBy: () =>
                Object.assign(
                  Effect.succeed(table === memories ? (input.listedMemories ?? rowsFor(table)) : rowsFor(table)),
                  {
                    limit: (limit: number) =>
                      Effect.succeed(
                        (table === memories ? (input.listedMemories ?? rowsFor(table)) : rowsFor(table)).slice(0, limit)
                      ),
                    for: () =>
                      Effect.succeed(table === memories ? (input.listedMemories ?? rowsFor(table)) : rowsFor(table))
                  }
                )
            })
        })
      }
    },
    insert: <TableType>(table: TableType) => {
      expect(table).toBe(memories)

      return {
        values: (values: typeof memories.$inferInsert) => ({
          returning: () => {
            input.insertedMemories?.push(values)

            const row = memoryRow({
              id: values.id,
              workspaceId: values.workspaceId,
              scopeType: values.scopeType,
              scopeId: values.scopeId,
              content: values.content,
              status: values.status ?? 'proposed',
              confidence: values.confidence ?? 'medium',
              sourceType: values.sourceType ?? null,
              sourceId: values.sourceId ?? null,
              createdByActorType: values.createdByActorType,
              createdByActorId: values.createdByActorId,
              approvedByUserId: values.approvedByUserId ?? null,
              createdAt: values.createdAt ?? toDate(0),
              updatedAt: values.updatedAt ?? toDate(0)
            })

            input.storedMemories?.push(row)

            return Effect.succeed([row])
          }
        })
      }
    },
    update: <TableType>(table: TableType) => {
      expect(table).toBe(memories)

      return {
        set: (values: Partial<typeof memories.$inferInsert>) => ({
          where: () => ({
            returning: () =>
              Effect.succeed([
                input.updatedMemory ??
                  memoryRow({
                    ...(values.status === undefined ? undefined : { status: values.status }),
                    ...(values.content === undefined ? undefined : { content: values.content }),
                    ...(values.approvedByUserId === undefined
                      ? undefined
                      : { approvedByUserId: values.approvedByUserId }),
                    ...(values.updatedAt === undefined ? undefined : { updatedAt: values.updatedAt })
                  })
              ])
          })
        })
      }
    },
    delete: () => ({
      where: () => Effect.succeed([])
    })
  }

  return {
    ...db,
    transaction: <A>(run: <TxType>(tx: TxType) => Effect.Effect<A, Error>) => run(db)
  }
}

function createService(input: {
  readonly db: unknown
  readonly notifications?: typeof Notifications.Service
  readonly auditRecords?: AuditRecord[]
  readonly liveEvents?: LiveEvent[]
  readonly workspaceRole?: string
  readonly member?: boolean
}) {
  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, input.db as never),
    Context.add(
      AuditService,
      AuditService.of({
        record: record =>
          Effect.sync(() => {
            input.auditRecords?.push(record)
          }),
        recordMany: records =>
          Effect.sync(() => {
            input.auditRecords?.push(...records)
          }),
        list: () => Effect.fail(new TestFailure({ message: 'not used' }))
      })
    ),
    Context.add(LiveEventService, LiveEventService.of(createLiveEventService(input.db, input.liveEvents ?? []))),
    Context.add(Notifications, input.notifications ?? silentNotifications),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () =>
          input.member === false
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.succeed(input.workspaceRole === undefined ? {} : { workspaceRole: input.workspaceRole })
      })
    )
  )

  return Effect.runPromise(MemoryService.pipe(Effect.provide(MemoryServiceLive), Effect.provide(context)))
}

describe('Memory state transitions', () => {
  test('allows only approved Milestone 4 transitions', () => {
    expect(() => assertMemoryTransition('proposed', 'accepted')).not.toThrow()
    expect(() => assertMemoryTransition('proposed', 'rejected')).not.toThrow()
    expect(() => assertMemoryTransition('accepted', 'deprecated')).not.toThrow()

    expect(() => assertMemoryTransition('accepted', 'rejected')).toThrow('Invalid Memory transition')
    expect(() => assertMemoryTransition('rejected', 'accepted')).toThrow('Invalid Memory transition')
    expect(() => assertMemoryTransition('deprecated', 'accepted')).toThrow('Invalid Memory transition')
  })

  test('requires a human reviewer identity for review transitions', () => {
    expect(reviewerUserIdForActor(humanActor)).toBe('user-1')
    expect(reviewerUserIdForActor(delegatedActor)).toBe('user-1')
    expect(() => reviewerUserIdForActor(autonomousAgent)).toThrow(ForbiddenError)
  })
})

describe('MemoryServiceLive', () => {
  it.effect('proposes Team-scoped Memory when the actor has Team content access', () =>
    Effect.gen(function* () {
      const auditRecords: AuditRecord[] = []
      const insertedMemories: (typeof memories.$inferInsert)[] = []
      const liveEvents: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], insertedMemories }),
          auditRecords,
          liveEvents
        })
      )

      const memory = yield* service.propose(humanActor, 'ws_1', {
        scopeType: 'team',
        scopeId: 'team-1',
        content: 'Use the team vocabulary.'
      })

      assert(memory.status !== 'already_proposed')
      expect(memory.status).toBe('proposed')
      expect(memory.confidence).toBe('medium')
      expect(insertedMemories[0]).toMatchObject({
        workspaceId: 'ws_1',
        scopeType: 'team',
        scopeId: 'team-1',
        content: 'Use the team vocabulary.',
        status: 'proposed',
        createdByActorType: 'human',
        createdByActorId: 'user-1'
      })
      expect(auditRecords[0]).toMatchObject({
        action: 'memory_proposed',
        entityType: 'memory',
        entityId: memory.id,
        metadata: { scopeType: 'team', scopeId: 'team-1', status: 'proposed' }
      })
      expect(auditRecords[0]?.metadata).not.toHaveProperty('content')
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.MemoryProposed,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        memoryid: memory.id,
        actorid: 'user-1',
        actortype: 'human',
        data: {
          kind: 'task_detail',
          operation: 'created',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          detailKind: 'memory',
          detailId: memory.id,
          detailOperation: 'created'
        }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('content')
    })
  )

  it.effect('accepts Memory straight away when its author could approve it anyway', () =>
    Effect.gen(function* () {
      const auditRecords: AuditRecord[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], storedMemories: [] }),
          auditRecords,
          workspaceRole: 'admin'
        })
      )

      const memory = yield* service.propose(humanActor, 'ws_1', {
        scopeType: 'team',
        scopeId: 'team-1',
        content: 'Use the team vocabulary.'
      })

      expect(memory.status).toBe('accepted')
      expect(auditRecords.map(record => record.action)).toEqual(['memory_proposed', 'memory_approved'])
    })
  )

  it.effect('proposes Team-scoped Memory for autonomous agents in the Workspace', () =>
    Effect.gen(function* () {
      const insertedMemories: (typeof memories.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], insertedMemories })
        })
      )

      yield* service.propose(autonomousAgent, 'ws_1', {
        scopeType: 'team',
        scopeId: 'team-1',
        content: 'Agents can propose reusable team memory.'
      })

      expect(insertedMemories[0]).toMatchObject({
        sourceType: 'agent',
        createdByActorType: 'agent',
        createdByActorId: 'agent-1'
      })
    })
  )

  it.effect('proposes Team-scoped Memory with delegated Agent attribution', () =>
    Effect.gen(function* () {
      const auditRecords: AuditRecord[] = []
      const insertedMemories: (typeof memories.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], insertedMemories }),
          auditRecords
        })
      )

      yield* service.propose(delegatedActor, 'ws_1', {
        scopeType: 'team',
        scopeId: 'team-1',
        content: 'Agents can propose team memory through delegated tools.'
      })

      expect(insertedMemories[0]).toMatchObject({
        sourceType: 'agent',
        createdByActorType: 'delegated_agent',
        createdByActorId: 'agent-1'
      })
      expect(auditRecords[0]).toMatchObject({ actor: delegatedActor })
    })
  )

  it.effect('puts proposed Memory in the Inbox of the Workspace’s reviewers, and settles it once reviewed', () =>
    Effect.gen(function* () {
      const notified: unknown[] = []
      const resolved: unknown[] = []
      const storedMemories: (typeof memories.$inferSelect)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], storedMemories, reviewers: [{ userId: 'owner-1' }] }),
          workspaceRole: 'owner',
          notifications: {
            ...silentNotifications,
            notify: request => Effect.sync(() => void notified.push(request)),
            resolve: request => Effect.sync(() => void resolved.push(request))
          }
        })
      )

      const memory = yield* service.propose(delegatedActor, 'ws_1', {
        scopeType: 'team',
        scopeId: 'team-1',
        content: 'Start Postgres before the tests.'
      })

      assert(memory.status !== 'already_proposed')
      expect(notified).toEqual([
        expect.objectContaining({
          subject: { kind: 'memory', id: memory.id },
          kind: 'proposal_waiting',
          deciders: ['owner-1'],
          payload: { proposalTitle: 'Start Postgres before the tests.' }
        })
      ])

      yield* service.approve(humanActor, memory.id)

      expect(resolved).toEqual([
        { subject: { kind: 'memory', id: memory.id }, kinds: ['proposal_waiting', 'memory_proposed'] }
      ])
    })
  )

  it.effect('rejects Team-scoped Memory proposals without Team content access', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()] }),
          member: false
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.propose(humanActor, 'ws_1', {
                scopeType: 'team',
                scopeId: 'team-1',
                content: 'Use the team vocabulary.'
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('Workspace membership required') })
    })
  )

  it.effect('allows Kit-scoped Memory proposals for Workspace members', () =>
    Effect.gen(function* () {
      const insertedMemories: (typeof memories.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ insertedMemories })
        })
      )

      yield* service.propose(humanActor, 'ws_1', {
        scopeType: 'kit',
        scopeId: '@acme/typescript-saas',
        content: 'Use the TypeScript SaaS Kit.'
      })

      expect(insertedMemories[0]).toMatchObject({ scopeType: 'kit', scopeId: '@acme/typescript-saas' })
    })
  )

  it.effect('allows Task-scoped Memory proposals by Workspace members', () =>
    Effect.gen(function* () {
      const insertedMemories: (typeof memories.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], tasks: [taskRow()], insertedMemories })
        })
      )

      yield* service.propose(humanActor, 'ws_1', {
        scopeType: 'task',
        scopeId: 'task-1',
        content: 'This item needs an implementation note.'
      })

      expect(insertedMemories[0]).toMatchObject({ scopeType: 'task', scopeId: 'task-1' })
    })
  )

  it.effect("lists every accepted Memory in the caller's Workspace in one query", () =>
    Effect.gen(function* () {
      const selectCalls: number[] = []

      const listedMemories = [
        memoryRow({ id: 'kit-memory', scopeType: 'kit', scopeId: 'kit-1', status: 'accepted' }),
        memoryRow({ id: 'team-1-memory', scopeType: 'team', scopeId: 'team-1', status: 'accepted' }),
        memoryRow({ id: 'team-2-memory', scopeType: 'team', scopeId: 'team-2', status: 'accepted' })
      ]

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow({ id: 'team-1' }), teamRow({ id: 'team-2' })],
            listedMemories,
            selectCalls
          })
        })
      )

      const result = yield* service.list(humanActor, 'ws_1')

      expect(result.items.map((item: Memory) => item.id)).toEqual(['kit-memory', 'team-1-memory', 'team-2-memory'])
      expect(selectCalls).toHaveLength(1)
    })
  )

  it.effect('limits non-accepted Memory lists to Workspace owners and admins', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ memories: [memoryRow({ status: 'proposed' })] }),
          workspaceRole: 'member'
        })
      )

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.list(humanActor, 'ws_1', { status: 'proposed' }))))
      ).toMatchObject({ message: expect.stringContaining('Workspace owner or admin required') })
    })
  )

  it.effect('reads every proposed Memory for a reviewer, past any list limit', () =>
    Effect.gen(function* () {
      const listedMemories = Array.from({ length: 101 }, (_, index) =>
        memoryRow({ id: `memory-${index}`, status: 'proposed' })
      )

      const proposals = (workspaceRole: string) =>
        Effect.flatMap(
          Effect.promise(() => createService({ db: createDb({ listedMemories }), workspaceRole })),
          service => service.proposals(humanActor, 'ws_1')
        )

      expect((yield* proposals('admin')).length).toBe(101)
    })
  )

  it.effect('approves proposed Memory as a Workspace admin and audits without Memory content', () =>
    Effect.gen(function* () {
      const auditRecords: AuditRecord[] = []
      const liveEvents: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            memories: [memoryRow({ id: 'memory-1', status: 'proposed', content: 'Sensitive implementation detail.' })],
            updatedMemory: memoryRow({ id: 'memory-1', status: 'accepted', approvedByUserId: 'user-1' })
          }),
          auditRecords,
          liveEvents,
          workspaceRole: 'admin'
        })
      )

      const result = yield* service.approve(humanActor, 'memory-1')

      expect(result.memory.status).toBe('accepted')
      expect(result.memory.approvedByUserId).toBe('user-1')
      expect(auditRecords[0]).toMatchObject({
        action: 'memory_approved',
        entityType: 'memory',
        entityId: 'memory-1',
        metadata: { from: 'proposed', to: 'accepted', scopeType: 'team', scopeId: 'team-1' }
      })
      expect(auditRecords[0]?.metadata).not.toHaveProperty('content')
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.MemoryAccepted,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        memoryid: 'memory-1',
        data: {
          kind: 'task_detail',
          operation: 'approved',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          detailKind: 'memory',
          detailId: 'memory-1',
          detailOperation: 'updated'
        }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('content')
    })
  )

  it.effect('rejects proposed Memory as a Workspace admin and emits no Memory content', () =>
    Effect.gen(function* () {
      const liveEvents: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            memories: [memoryRow({ id: 'memory-1', status: 'proposed', content: 'Sensitive implementation detail.' })],
            updatedMemory: memoryRow({ id: 'memory-1', status: 'rejected' })
          }),
          liveEvents,
          workspaceRole: 'admin'
        })
      )

      const result = yield* service.reject(humanActor, 'memory-1')

      expect(result.memory.status).toBe('rejected')
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.MemoryRejected,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        memoryid: 'memory-1',
        data: {
          kind: 'task_detail',
          operation: 'rejected',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          detailKind: 'memory',
          detailId: 'memory-1',
          detailOperation: 'updated'
        }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('content')
    })
  )

  it.effect('deprecates accepted Memory as a Workspace admin and emits no Memory content', () =>
    Effect.gen(function* () {
      const liveEvents: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            memories: [memoryRow({ id: 'memory-1', status: 'accepted', content: 'Sensitive implementation detail.' })],
            updatedMemory: memoryRow({ id: 'memory-1', status: 'deprecated' })
          }),
          liveEvents,
          workspaceRole: 'admin'
        })
      )

      const result = yield* service.deprecate(humanActor, 'memory-1')

      expect(result.memory.status).toBe('deprecated')
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.MemoryDeprecated,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        memoryid: 'memory-1',
        data: {
          kind: 'task_detail',
          operation: 'deleted',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          detailKind: 'memory',
          detailId: 'memory-1',
          detailOperation: 'deleted'
        }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('content')
    })
  )

  it.effect('edits proposed Memory as a Workspace admin before it is reviewed, and audits without its content', () =>
    Effect.gen(function* () {
      const auditRecords: AuditRecord[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ memories: [memoryRow({ status: 'proposed' })] }),
          auditRecords,
          workspaceRole: 'admin'
        })
      )

      expect(yield* service.edit(humanActor, 'memory-1', { content: 'Use TestClock in timing tests.' })).toMatchObject({
        content: 'Use TestClock in timing tests.',
        status: 'proposed'
      })
      expect(auditRecords).toEqual([
        expect.objectContaining({ action: 'memory_edited', entityType: 'memory', entityId: 'memory-1' })
      ])
      expect(auditRecords[0]?.metadata).not.toHaveProperty('content')
    })
  )

  it.effect('edits no Memory once it is reviewed, and none for a member who cannot review it', () =>
    Effect.gen(function* () {
      const edit = (status: Memory['status'], workspaceRole: string) =>
        Effect.promise(() =>
          createService({ db: createDb({ memories: [memoryRow({ status })] }), workspaceRole })
        ).pipe(
          Effect.flatMap(service => service.edit(humanActor, 'memory-1', { content: 'Changed' })),
          Effect.flip,
          Effect.map(error => error.message)
        )

      expect(yield* edit('accepted', 'admin')).toBe('Only proposed Memory can be edited')
      expect(yield* edit('proposed', 'member')).toBe('Workspace owner or admin required')
    })
  )
})
