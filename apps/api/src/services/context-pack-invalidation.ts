import { currentDate } from '@kitman/core/time'
import { LiveEventTypes } from '@kitman/core'
import { contextPacks } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { ActorContext } from '../auth/actor-context'
import { taskLiveEvent } from './live-event-builder'
import type { LiveEventTransaction, LiveEventTransactionDb } from './live-event.service'

export type ContextInvalidationChange = {
  readonly reason: string
  readonly changedEntityType: string
  readonly changedEntityId?: string
}

export type ContextInvalidationTask = {
  readonly id: string
  readonly workspaceId: string
}

const invalidationColumns = {
  id: contextPacks.id,
  workspaceId: contextPacks.workspaceId,
  teamId: contextPacks.teamId,
  taskId: contextPacks.taskId,
  mode: contextPacks.mode
}

type ContextPackInvalidationRow = Pick<
  typeof contextPacks.$inferSelect,
  'id' | 'workspaceId' | 'teamId' | 'taskId' | 'mode'
>

export function appendTaskContextPackInvalidations(input: {
  readonly db: Pick<LiveEventTransactionDb, 'select'>
  readonly append: LiveEventTransaction['append']
  readonly appendMany: LiveEventTransaction['appendMany']
  readonly actor: ActorContext
  readonly task: ContextInvalidationTask
  readonly change: ContextInvalidationChange
  readonly time?: Date
}) {
  return Effect.gen(function* () {
    const rows = yield* input.db
      .select(invalidationColumns)
      .from(contextPacks)
      .where(eq(contextPacks.taskId, input.task.id))
      .limit(1000)

    yield* appendContextPackInvalidations({ ...input, rows, time: input.time ?? (yield* currentDate) })
  })
}

export function appendTeamContextPackInvalidations(input: {
  readonly db: Pick<LiveEventTransactionDb, 'select'>
  readonly append: LiveEventTransaction['append']
  readonly appendMany: LiveEventTransaction['appendMany']
  readonly actor: ActorContext
  readonly workspaceId: string
  readonly teamId: string
  readonly change: ContextInvalidationChange
  readonly time?: Date
}) {
  return Effect.gen(function* () {
    const rows = yield* input.db
      .select(invalidationColumns)
      .from(contextPacks)
      .where(eq(contextPacks.teamId, input.teamId))
      .limit(1000)

    yield* appendContextPackInvalidations({ ...input, rows, time: input.time ?? (yield* currentDate) })
  })
}

function appendContextPackInvalidations(input: {
  readonly rows: readonly ContextPackInvalidationRow[]
  readonly append: LiveEventTransaction['append']
  readonly appendMany: LiveEventTransaction['appendMany']
  readonly actor: ActorContext
  readonly change: ContextInvalidationChange
  readonly time: Date
}) {
  const events = input.rows.map(row =>
    taskLiveEvent({
      type: LiveEventTypes.ContextPackInvalidated,
      actor: input.actor,
      workspaceId: row.workspaceId,
      teamId: row.teamId,
      taskId: row.taskId,
      contextPackId: row.id,
      source: `/workspaces/${row.workspaceId}/tasks/${row.taskId}/context-packs/${row.id}`,
      subject: row.id,
      time: input.time,
      data: {
        contextPackId: row.id,
        mode: row.mode,
        reason: input.change.reason,
        changedEntityType: input.change.changedEntityType,
        ...(input.change.changedEntityId === undefined ? undefined : { changedEntityId: input.change.changedEntityId })
      }
    })
  )

  return input.appendMany(events)
}
