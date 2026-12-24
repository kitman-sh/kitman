import { beforeAll, describe, expect, it } from '@effect/vitest'
import { RunOperations } from '@kitman/application'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { organizations, taskExecutionRecords, taskThreadEntries } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { Db, DbLive } from '../infra/db'
import { TaskExecutionRecordService, TaskExecutionRecordServiceLive } from './task-execution-record.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `task-ledger-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const taskId = `${id}-task`

contract('Task execution record against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = DbLive.pipe(Layer.provide(client))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      TaskExecutionRecordServiceLive.pipe(
        Layer.provide(
          Layer.merge(
            database,
            Layer.succeed(
              RunOperations,
              // SAFETY: the record reads nothing else of it.
              RunOperations.of({ projectedStatuses: () => Effect.succeed(new Map()) } as never)
            )
          )
        )
      )
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, Db | TaskExecutionRecordService>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const comment = (entryId: string, at: Date) =>
    Effect.flatMap(Db, db =>
      db.insert(taskThreadEntries).values({
        id: `${id}-${entryId}`,
        workspaceId,
        taskId,
        kind: 'note',
        content: entryId,
        actorType: 'human',
        actorId: 'ada',
        createdAt: at
      })
    )

  const list = Effect.flatMap(TaskExecutionRecordService, service => service.list({ taskId, workspaceId, query: {} }))

  const stored = Effect.flatMap(Db, db =>
    db
      .select({ sequence: taskExecutionRecords.sequence })
      .from(taskExecutionRecords)
      .where(eq(taskExecutionRecords.taskId, taskId))
  )

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = toDate(wallClockMillis())

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
        yield* seedTeam(db, { workspaceId, teamId: `${id}-team`, key: 'LDG' })
        yield* seedTask(db, {
          id: taskId,
          workspaceId,
          teamId: `${id}-team`,
          key: 'LDG',
          number: 1,
          title: 'Keep a ledger',
          state: 'Backlog'
        })
        yield* comment('first', toDate(wallClockMillis() - 1_000))
      })
    )
  )

  it.live('records each source once, and what appears after a read on the next one', () =>
    run(
      Effect.gen(function* () {
        expect((yield* list).items).toHaveLength(1)

        const [first] = yield* stored

        expect((yield* list).items).toHaveLength(1)
        expect(yield* stored).toEqual([first])

        yield* comment('second', toDate(wallClockMillis()))

        expect((yield* list).items.map(item => item.kind)).toEqual(['task_thread_entry', 'task_thread_entry'])
        expect(yield* stored).toHaveLength(2)
      })
    )
  )
})
