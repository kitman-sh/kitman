import { TasksDb } from '@kitman/tasks/infrastructure'
import { sql } from 'drizzle-orm'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { workspaceId } from './qa-fixtures'
import { organizations } from './schema'

export class QaSeedFailed extends Data.TaggedError('QaSeedFailed')<{ readonly message: string }> {}

export class AnotherWorkspace extends Data.TaggedError('AnotherWorkspace')<{ readonly message: string }> {}

/**
 * Whether the QA Workspace exists, failing when any other does. It locks the Workspaces until the transaction ends, so
 * none can appear between the check and what the caller writes.
 */
export const qaWorkspaceExists = (doing: string) =>
  Effect.gen(function* () {
    const db = yield* TasksDb
    yield* db.execute(sql`lock table ${organizations} in share row exclusive mode`)
    const existing = yield* db.select().from(organizations)

    if (existing.some(row => row.id !== workspaceId || row.name !== 'QA Workspace'))
      return yield* new AnotherWorkspace({ message: `Refusing to ${doing} a database containing another Workspace` })

    return existing.length > 0
  })
