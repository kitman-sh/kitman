import { toDate, toIso } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import * as Cause from 'effect/Cause'
import * as RuntimeType from '@kitman/core/runtime-type'
import { LiveEventTypes, type LiveEvent, type Session } from '@kitman/core'
import { teams, taskThreadEntries, tasks, workSessions, type workSessionUpdates } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { Db } from '../infra/db'
import { AuditService, type AuditServiceValue } from './audit.service'
import { LiveEventService, type LiveEventServiceValue } from './live-event.service'
import { SessionService, SessionServiceLive } from './session.service'
import { WorkspaceAccessService } from './workspace-access.service'
import { ForbiddenError } from '../http-error'
import { taskRowFixture } from '../test/task-fixtures'

type AuditRecord = Parameters<AuditServiceValue['record']>[0]

type FakeTransactionalDb = {
  readonly transaction: <A>(run: <TxType>(tx: TxType) => Effect.Effect<A, Error>) => Effect.Effect<A, Error>
}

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
    title: 'Wire Sessions',
    description: null,
    acceptanceCriteriaJson: [],
    createdAt: toDate(0),
    updatedAt: toDate(0),
    ...overrides
  })

const sessionRow = (overrides: Partial<typeof workSessions.$inferSelect> = {}): typeof workSessions.$inferSelect => ({
  id: 'session-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  actorName: null,
  delegatedByUserId: 'user-1',
  agentName: 'OpenCode',
  agentIdentityId: null,
  runtimeMetadataJson: {},
  modelMetadataJson: {},
  status: 'active',
  summary: null,
  startedAt: toDate(0),
  endedAt: null,
  createdAt: toDate(0),
  updatedAt: toDate(0),
  ...overrides
})

const updateRow = (
  overrides: Partial<typeof workSessionUpdates.$inferSelect> = {}
): typeof workSessionUpdates.$inferSelect => ({
  id: 'update-1',
  stepAttemptId: null,
  sessionId: 'session-1',
  taskId: 'task-1',
  kind: 'decision',
  content: 'Use work_sessions for product Sessions.',
  metadataJson: {},
  createdAt: toDate(0),
  ...overrides
})

function hasTransaction<ValueType>(value: ValueType): value is ValueType & FakeTransactionalDb {
  if (!RuntimeType.isObject(value) || value === null) return false

  return RuntimeType.isFunction(Object.getOwnPropertyDescriptor(value, 'transaction')?.value)
}

function createLiveEventService<DbType>(db: DbType, events: LiveEvent[]): LiveEventServiceValue {
  const append = (event: LiveEvent) =>
    Effect.sync(() => {
      const liveEvent = event
      events.push(liveEvent)

      return liveEvent
    })

  const appendMany = (batch: readonly LiveEvent[]) => Effect.forEach(batch, append, { concurrency: 1 })

  // SAFETY: test double; only the members this test exercises are provided.
  return {
    append,
    replay: () => Effect.fail(new TestFailure({ message: 'not used' })),
    withTransaction: operation =>
      hasTransaction(db)
        ? // SAFETY: test double; only the members this test exercises are provided.
          db.transaction(tx => operation({ db: tx as never, append, appendMany }))
        : operation({ db: db as never, append, appendMany })
  }
}

function createDb(input: {
  readonly teams?: readonly TeamRow[]
  readonly tasks?: readonly (typeof tasks.$inferSelect)[]
  readonly sessions?: readonly (typeof workSessions.$inferSelect)[]
  readonly insertedSessions?: (typeof workSessions.$inferInsert)[]
  readonly insertedUpdates?: (typeof workSessionUpdates.$inferInsert)[]
  readonly insertedThreadEntries?: (typeof taskThreadEntries.$inferInsert)[]
  readonly transactionWrites?: string[]
  readonly updatedSession?: typeof workSessions.$inferSelect
}) {
  let transactionDepth = 0

  const rowsFor = <TableType>(table: TableType) => {
    if (table === teams) return [...(input.teams ?? [])]

    if (table === tasks) return [...(input.tasks ?? [])]

    if (table === workSessions) return [...(input.sessions ?? [])]

    return []
  }

  const db = {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: () => ({
          limit: (limit: number) => Effect.succeed(rowsFor(table).slice(0, limit)),
          orderBy: () => ({ limit: (limit: number) => Effect.succeed(rowsFor(table).slice(0, limit)) })
        })
      })
    }),
    insert: <TableType>(table: TableType) => ({
      values: (
        values:
          | typeof workSessions.$inferInsert
          | typeof workSessionUpdates.$inferInsert
          | typeof taskThreadEntries.$inferInsert
      ) => ({
        returning: () => {
          if (table === workSessions) {
            // SAFETY: test double; only the members this test exercises are provided.
            const sessionValues = values as typeof workSessions.$inferInsert
            input.insertedSessions?.push(sessionValues)

            return Effect.succeed([
              sessionRow({
                id: sessionValues.id,
                workspaceId: sessionValues.workspaceId,
                teamId: sessionValues.teamId ?? null,
                taskId: sessionValues.taskId,
                actorType: sessionValues.actorType,
                actorId: sessionValues.actorId,
                actorName: sessionValues.actorName ?? null,
                delegatedByUserId: sessionValues.delegatedByUserId ?? null,
                agentName: sessionValues.agentName ?? null,
                agentIdentityId: sessionValues.agentIdentityId ?? null,
                runtimeMetadataJson: sessionValues.runtimeMetadataJson ?? {},
                modelMetadataJson: sessionValues.modelMetadataJson ?? {},
                status: sessionValues.status ?? 'active',
                summary: sessionValues.summary ?? null,
                startedAt: sessionValues.startedAt,
                createdAt: sessionValues.createdAt ?? toDate(0),
                updatedAt: sessionValues.updatedAt ?? toDate(0)
              })
            ])
          }

          if (table === taskThreadEntries) {
            // SAFETY: test double; only the members this test exercises are provided.
            const threadValues = values as typeof taskThreadEntries.$inferInsert
            input.insertedThreadEntries?.push(threadValues)
            input.transactionWrites?.push(`${transactionDepth}:thread_entry`)

            return Effect.succeed([threadValues])
          }

          // SAFETY: test double; only the members this test exercises are provided.
          const updateValues = values as typeof workSessionUpdates.$inferInsert
          input.insertedUpdates?.push(updateValues)
          input.transactionWrites?.push(`${transactionDepth}:session_update`)

          return Effect.succeed([
            updateRow({
              id: updateValues.id,
              sessionId: updateValues.sessionId ?? null,
              taskId: updateValues.taskId ?? null,
              kind: updateValues.kind,
              content: updateValues.content,
              metadataJson: updateValues.metadataJson ?? {},
              createdAt: updateValues.createdAt ?? toDate(0)
            })
          ])
        }
      })
    }),
    update: <TableType>(table: TableType) => {
      expect(table).toBe(workSessions)

      return {
        set: (values: Partial<typeof workSessions.$inferInsert>) => ({
          where: () => ({
            returning: () =>
              Effect.succeed([
                input.updatedSession ??
                  sessionRow({
                    status: values.status ?? 'ended',
                    summary: values.summary ?? 'Done',
                    endedAt: values.endedAt ?? toDate(1),
                    updatedAt: values.updatedAt ?? toDate(1)
                  })
              ])
          })
        })
      }
    },
    transaction: <A, E>(run: <TxType>(tx: TxType) => Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        transactionDepth += 1
        const result = yield* run(db)
        transactionDepth -= 1

        return result
      })
  }

  return db
}

function createService(input: {
  readonly db: unknown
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

  return Effect.runPromise(SessionService.pipe(Effect.provide(SessionServiceLive), Effect.provide(context)))
}

describe('SessionServiceLive', () => {
  it.effect('creates Sessions with delegated actor attribution', () =>
    Effect.gen(function* () {
      const insertedSessions: (typeof workSessions.$inferInsert)[] = []
      const liveEvents: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], tasks: [taskRow()], insertedSessions }),
          liveEvents
        })
      )

      const session = yield* service.create(delegatedActor, 'task-1', { summary: 'Starting implementation.' })

      expect(session.status).toBe('active')
      expect(insertedSessions[0]).toMatchObject({
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1',
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1',
        agentName: 'OpenCode',
        agentIdentityId: 'agent-1',
        summary: 'Starting implementation.'
      })
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.SessionCreated,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        taskid: 'task-1',
        sessionid: session.id,
        actorid: 'agent-1',
        actortype: 'delegated_agent',
        data: { sessionId: session.id, status: 'active' }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('summary')
    })
  )

  it.effect('creates Sessions with autonomous agent attribution', () =>
    Effect.gen(function* () {
      const insertedSessions: (typeof workSessions.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], tasks: [taskRow()], insertedSessions })
        })
      )

      yield* service.create(autonomousAgent, 'task-1', { summary: 'Autonomous work.' })

      expect(insertedSessions[0]).toMatchObject({
        actorType: 'agent',
        actorId: 'agent-1',
        delegatedByUserId: null,
        agentName: 'agent-1',
        agentIdentityId: 'agent-1'
      })
    })
  )

  it.effect('rejects Session AgentIdentity forgery', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], tasks: [taskRow()] })
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(service.create(delegatedActor, 'task-1', { agentIdentityId: 'other-agent' }))
          )
        )
      ).toMatchObject({ code: 'forbidden', status: 403 })
    })
  )

  it.effect('lists Sessions for an authorized Task', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({ teams: [teamRow()], tasks: [taskRow()], sessions: [sessionRow()] })
        })
      )

      const result = yield* service.list(delegatedActor, 'task-1')

      expect(result.items.map((item: Session) => item.id)).toEqual(['session-1'])
    })
  )

  it.effect('ends a Session without deleting updates', () =>
    Effect.gen(function* () {
      const liveEvents: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            sessions: [sessionRow()],
            updatedSession: sessionRow({ status: 'ended', summary: 'Done', endedAt: toDate(1) })
          }),
          liveEvents
        })
      )

      const session = yield* service.end(delegatedActor, 'session-1', { summary: 'Done' })

      expect(session.status).toBe('ended')
      expect(session.endedAt).toBe(toIso(1))
      expect(session.summary).toBe('Done')
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.SessionEnded,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        taskid: 'task-1',
        sessionid: 'session-1',
        data: { sessionId: 'session-1', status: 'ended' }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('summary')
    })
  )

  it.effect('records SessionUpdates and audits without raw content', () =>
    Effect.gen(function* () {
      const auditRecords: AuditRecord[] = []
      const insertedUpdates: (typeof workSessionUpdates.$inferInsert)[] = []
      const insertedThreadEntries: (typeof taskThreadEntries.$inferInsert)[] = []
      const transactionWrites: string[] = []
      const liveEvents: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            sessions: [sessionRow()],
            insertedUpdates,
            insertedThreadEntries,
            transactionWrites
          }),
          auditRecords,
          liveEvents
        })
      )

      const update = yield* service.recordUpdate(delegatedActor, 'session-1', {
        kind: 'decision',
        content: 'Use work_sessions for product Sessions.',
        metadata: { file: 'docs/16_DATA_MODEL.md' }
      })

      expect(update.kind).toBe('decision')
      expect(insertedUpdates[0]).toMatchObject({
        sessionId: 'session-1',
        taskId: 'task-1',
        kind: 'decision',
        content: 'Use work_sessions for product Sessions.',
        metadataJson: { file: 'docs/16_DATA_MODEL.md' }
      })
      expect(insertedThreadEntries[0]).toMatchObject({
        workspaceId: 'ws_1',
        taskId: 'task-1',
        sessionId: 'session-1',
        kind: 'decision',
        content: 'Use work_sessions for product Sessions.',
        metadataJson: { file: 'docs/16_DATA_MODEL.md' },
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1'
      })
      expect(transactionWrites).toEqual(['1:session_update', '1:thread_entry'])
      expect(auditRecords[0]).toMatchObject({
        actor: delegatedActor,
        action: 'session_update_recorded',
        entityType: 'session_update',
        entityId: update.id,
        metadata: { sessionId: 'session-1', taskId: 'task-1', kind: 'decision' }
      })
      expect(auditRecords[0]?.metadata).not.toHaveProperty('content')
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.SessionUpdateCreated,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        taskid: 'task-1',
        sessionid: 'session-1',
        data: {
          kind: 'session',
          operation: 'created',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          sessionId: 'session-1',
          taskId: 'task-1'
        }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('content')
      expect(liveEvents[0]?.data).not.toHaveProperty('metadata')
    })
  )
})
