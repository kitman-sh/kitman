import { toDate } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import * as Cause from 'effect/Cause'
import * as RuntimeType from '@kitman/core/runtime-type'
import { LiveEventTypes, type LiveEvent, type TaskLink } from '@kitman/core'
import { teams, taskLinks, taskThreadEntries, tasks } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError } from '../http-error'
import { Db } from '../infra/db'
import { LiveEventService, type LiveEventServiceValue } from './live-event.service'
import { TaskLinkService, TaskLinkServiceLive } from './task-link.service'
import { WorkspaceAccessService } from './workspace-access.service'
import { objectProperty, queryChunks, stringChunk, paramValue } from '../test/fake-sql'
import { taskRowFixture } from '../test/task-fixtures'

type FakeTransactionalDb = {
  readonly transaction: <A>(run: <TxType>(tx: TxType) => Effect.Effect<A, Error>) => Effect.Effect<A, Error>
}

const delegatedActor: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  toolName: 'OpenCode'
}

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
    title: 'Link delivery artifact',
    description: null,
    acceptanceCriteriaJson: [],
    createdAt: toDate(0),
    updatedAt: toDate(0),
    ...overrides
  })

const linkRow = (overrides: Partial<typeof taskLinks.$inferSelect> = {}): typeof taskLinks.$inferSelect => ({
  id: 'link-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  kind: 'merge_request',
  url: 'https://gitlab.example.com/project/merge_requests/1',
  title: 'Draft implementation MR',
  provider: 'gitlab',
  externalId: '1',
  metadataJson: {},
  createdByActorType: 'delegated_agent',
  createdByActorId: 'agent-1',
  createdAt: toDate(0),
  ...overrides
})

const threadEntryRow = (
  overrides: Partial<typeof taskThreadEntries.$inferSelect> = {}
): typeof taskThreadEntries.$inferSelect => ({
  id: 'thread-entry-link-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  sessionId: null,
  replyToEntryId: null,
  kind: 'link',
  content: 'Draft implementation MR',
  metadataJson: {},
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  createdAt: toDate(0),
  ...overrides
})

type FakeSelectRow = TeamRow | typeof tasks.$inferSelect | typeof taskLinks.$inferSelect

type FakeEqCheck = { readonly column: unknown; readonly value: unknown }

function collectEqChecks<ConditionType>(condition: ConditionType, checks: FakeEqCheck[] = []): readonly FakeEqCheck[] {
  const chunks = queryChunks(condition)

  if (!chunks) return checks

  for (let index = 0; index < chunks.length - 2; index += 1) {
    if (stringChunk(chunks[index + 1]) === ' = ') {
      checks.push({ column: chunks[index], value: paramValue(chunks[index + 2]) })
    }
  }

  for (const chunk of chunks) collectEqChecks(chunk, checks)

  return checks
}

function propertyEquals<ValueType>(row: FakeSelectRow, key: string, value: ValueType) {
  return objectProperty(row, key) === value
}

function matchesEqCheck(row: FakeSelectRow, check: FakeEqCheck) {
  if (check.column === teams.id) return propertyEquals(row, 'id', check.value)

  if (check.column === tasks.id) return propertyEquals(row, 'id', check.value)

  if (check.column === taskLinks.id) return propertyEquals(row, 'id', check.value)

  if (check.column === taskLinks.taskId) return propertyEquals(row, 'taskId', check.value)

  throw new Error('Unsupported fake DB predicate')
}

function matchesWhere<ConditionType>(row: FakeSelectRow, condition: ConditionType) {
  if (condition === undefined) return true
  const checks = collectEqChecks(condition)

  if (checks.length === 0) return true

  return checks.every(check => matchesEqCheck(row, check))
}

function queryRows<ConditionType>(rows: readonly FakeSelectRow[], condition: ConditionType) {
  const selectedRows = () => rows.filter(row => matchesWhere(row, condition))
  const effect = Effect.succeed(selectedRows())

  return Object.assign(effect, {
    limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit)),
    orderBy: () => ({
      limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit))
    })
  })
}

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
  readonly links?: readonly (typeof taskLinks.$inferSelect)[]
  readonly insertedLinks?: (typeof taskLinks.$inferInsert)[]
  readonly insertedThreadEntries?: (typeof taskThreadEntries.$inferInsert)[]
  readonly deletedLinkIds?: string[]
}) {
  const rowsFor = <TableType>(table: TableType) => {
    if (table === teams) return [...(input.teams ?? [])]

    if (table === tasks) return [...(input.tasks ?? [])]

    if (table === taskLinks) return [...(input.links ?? [])]

    return []
  }

  const db = {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: <ConditionType>(condition: ConditionType) => queryRows(rowsFor(table), condition)
      })
    }),
    insert: <TableType>(table: TableType) => ({
      values: (values: typeof taskLinks.$inferInsert | typeof taskThreadEntries.$inferInsert) => ({
        returning: () => {
          if (table === taskLinks) {
            if (!('url' in values)) throw new Error('Expected Task link insert values')
            input.insertedLinks?.push(values)

            return Effect.succeed([
              linkRow({
                id: values.id,
                workspaceId: values.workspaceId,
                taskId: values.taskId,
                kind: values.kind,
                url: values.url,
                title: values.title ?? null,
                provider: values.provider ?? null,
                externalId: values.externalId ?? null,
                metadataJson: values.metadataJson ?? {},
                createdByActorType: values.createdByActorType,
                createdByActorId: values.createdByActorId,
                createdAt: values.createdAt ?? toDate(0)
              })
            ])
          }

          if (table === taskThreadEntries) {
            if (!('content' in values)) throw new Error('Expected Task thread entry insert values')
            input.insertedThreadEntries?.push(values)

            return Effect.succeed([
              threadEntryRow({
                id: values.id,
                workspaceId: values.workspaceId,
                taskId: values.taskId,
                kind: values.kind,
                content: values.content,
                metadataJson: values.metadataJson ?? {},
                actorType: values.actorType,
                actorId: values.actorId,
                delegatedByUserId: values.delegatedByUserId ?? null,
                createdAt: values.createdAt ?? toDate(0)
              })
            ])
          }

          throw new Error('Unexpected insert table')
        }
      })
    }),
    delete: <TableType>(table: TableType) => {
      expect(table).toBe(taskLinks)

      return {
        where: () =>
          Effect.sync(() => {
            input.deletedLinkIds?.push(input.links?.[0]?.id ?? 'link-1')
          })
      }
    },
    transaction: <A, E>(run: <TxType>(tx: TxType) => Effect.Effect<A, E>) => run(db)
  }

  return db
}

function createService(input: {
  readonly db: unknown
  readonly liveEvents?: LiveEvent[]
  readonly workspaceRole?: string
  readonly member?: boolean
}) {
  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, input.db as never),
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

  return Effect.runPromise(TaskLinkService.pipe(Effect.provide(TaskLinkServiceLive), Effect.provide(context)))
}

describe('TaskLinkServiceLive', () => {
  it.effect('creates delivery artifact links and mirrors them into the Task thread', () =>
    Effect.gen(function* () {
      const insertedLinks: (typeof taskLinks.$inferInsert)[] = []
      const insertedThreadEntries: (typeof taskThreadEntries.$inferInsert)[] = []
      const liveEvents: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            insertedLinks,
            insertedThreadEntries
          }),
          liveEvents
        })
      )

      const result = yield* service.create(delegatedActor, 'task-1', {
        kind: 'merge_request',
        url: 'https://gitlab.example.com/project/merge_requests/1',
        title: 'Draft implementation MR',
        provider: 'gitlab',
        externalId: '1',
        metadata: { sha: 'abc123' }
      })

      expect(result.link).toMatchObject({
        id: insertedLinks[0]?.id,
        workspaceId: 'ws_1',
        taskId: 'task-1',
        kind: 'merge_request',
        url: 'https://gitlab.example.com/project/merge_requests/1',
        title: 'Draft implementation MR',
        provider: 'gitlab',
        externalId: '1',
        metadata: { sha: 'abc123' },
        createdByActorType: 'delegated_agent',
        createdByActorId: 'agent-1'
      })
      expect(result.threadEntryId).toBe(insertedThreadEntries[0]?.id)
      expect(insertedThreadEntries[0]).toMatchObject({
        workspaceId: 'ws_1',
        taskId: 'task-1',
        kind: 'link',
        content: 'Draft implementation MR',
        metadataJson: {
          linkId: result.link.id,
          kind: 'merge_request',
          url: 'https://gitlab.example.com/project/merge_requests/1',
          provider: 'gitlab',
          externalId: '1'
        },
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1'
      })
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.TaskLinkCreated,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        taskid: 'task-1',
        actorid: 'agent-1',
        actortype: 'delegated_agent',
        data: {
          kind: 'task_detail',
          operation: 'created',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          taskId: 'task-1',
          detailKind: 'link',
          detailId: result.link.id,
          detailOperation: 'created'
        }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('url')
      expect(liveEvents[0]?.data).not.toHaveProperty('metadata')
    })
  )

  it.effect('creates SSH repository artifact links', () =>
    Effect.gen(function* () {
      const insertedLinks: (typeof taskLinks.$inferInsert)[] = []
      const insertedThreadEntries: (typeof taskThreadEntries.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            insertedLinks,
            insertedThreadEntries
          })
        })
      )

      const result = yield* service.create(delegatedActor, 'task-1', {
        kind: 'repository',
        url: 'git@gitlab.com:acme/kitman/platform.git',
        title: 'Platform repository',
        provider: 'gitlab'
      })

      expect(result.link).toMatchObject({
        kind: 'repository',
        url: 'git@gitlab.com:acme/kitman/platform.git',
        title: 'Platform repository',
        provider: 'gitlab'
      })
      expect(insertedThreadEntries[0]?.metadataJson).toMatchObject({
        linkId: result.link.id,
        kind: 'repository',
        url: 'git@gitlab.com:acme/kitman/platform.git',
        provider: 'gitlab'
      })
    })
  )

  it.effect('rejects unsupported artifact URLs before writing', () =>
    Effect.gen(function* () {
      const insertedLinks: (typeof taskLinks.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            insertedLinks
          })
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.create(delegatedActor, 'task-1', {
                kind: 'merge_request',
                url: 'file:///tmp/not-allowed.patch'
              })
            )
          )
        )
      ).toBeInstanceOf(BadRequestError)
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.create(delegatedActor, 'task-1', {
                kind: 'repository',
                url: 'ssh://git@gitlab.com/acme/kitman/platform.git'
              })
            )
          )
        )
      ).toBeInstanceOf(BadRequestError)
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.create(delegatedActor, 'task-1', {
                kind: 'repository',
                url: 'git@gitlab.com:../platform.git'
              })
            )
          )
        )
      ).toBeInstanceOf(BadRequestError)
      expect(insertedLinks).toEqual([])
    })
  )

  it.effect('rejects raw delivery output in Task link metadata', () =>
    Effect.gen(function* () {
      const insertedLinks: (typeof taskLinks.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            insertedLinks
          })
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.create(delegatedActor, 'task-1', {
                kind: 'change_request',
                url: 'https://github.com/acme/acme/pull/1',
                provider: 'github',
                externalId: '1',
                metadata: { sourceBranch: 'kitman/task/run-1', patchBody: 'diff --git a/file b/file' }
              })
            )
          )
        )
      ).toBeInstanceOf(BadRequestError)
      expect(insertedLinks).toEqual([])
    })
  )

  it.effect('lists authorized Task links', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            links: [
              linkRow(),
              linkRow({
                id: 'link-2',
                kind: 'preview',
                url: 'https://preview.example.com/task-1',
                title: 'Preview',
                provider: null,
                externalId: null
              })
            ]
          })
        })
      )

      const result = yield* service.list(delegatedActor, 'task-1')

      expect(result.items.map((item: TaskLink) => item.id)).toEqual(['link-1', 'link-2'])
      expect(result.items[1]).toMatchObject({
        kind: 'preview',
        url: 'https://preview.example.com/task-1',
        title: 'Preview'
      })
      expect(result.items[1]?.provider).toBeUndefined()
    })
  )

  it.effect('caps Task link listing', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            links: [linkRow({ id: 'link-1' }), linkRow({ id: 'link-2' }), linkRow({ id: 'link-3' })]
          })
        })
      )

      const result = yield* service.list(delegatedActor, 'task-1', { limit: 2 })

      expect(result.items.map((item: TaskLink) => item.id)).toEqual(['link-1', 'link-2'])
    })
  )

  it.effect('deletes authorized Task links', () =>
    Effect.gen(function* () {
      const deletedLinkIds: string[] = []
      const liveEvents: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            links: [linkRow({ id: 'link-1' })],
            deletedLinkIds
          }),
          liveEvents
        })
      )

      expect(yield* service.delete(delegatedActor, 'link-1')).toEqual({ deleted: true })
      expect(deletedLinkIds).toEqual(['link-1'])
      expect(liveEvents[0]).toMatchObject({
        type: LiveEventTypes.TaskLinkDeleted,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        taskid: 'task-1',
        data: {
          kind: 'task_detail',
          operation: 'deleted',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          taskId: 'task-1',
          detailKind: 'link',
          detailId: 'link-1',
          detailOperation: 'deleted'
        }
      })
      expect(liveEvents[0]?.data).not.toHaveProperty('url')
    })
  )
})
