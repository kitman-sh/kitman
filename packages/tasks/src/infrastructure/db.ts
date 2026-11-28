import * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

const make = PgDrizzle.makeWithDefaults()

/** Drizzle over the application's PgClient, so its queries join the transaction a command runs in. */
export class TasksDb extends Context.Service<TasksDb, Effect.Success<typeof make>>()('@kitman/tasks/TasksDb') {}

export const TasksDbLive = Layer.effect(TasksDb)(make)
