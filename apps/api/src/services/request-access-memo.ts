import type { tasks } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type { ActorContext } from '../auth/actor-context'
import type { WorkspaceAccessSnapshot } from './workspace-access.service'

type Memo = {
  readonly actor: ActorContext
  readonly members: Map<string, Effect.Effect<WorkspaceAccessSnapshot, Error>>
  readonly tasks: Map<string, Effect.Effect<typeof tasks.$inferSelect, Error>>
}

/**
 * Lookups one request's actor repeats, its Workspace membership and the Task rows its reads check access through,
 * kept for that request only. A route opts in where it fans out to services that each check the same access; a
 * long-lived connection never does, so a revoked membership is seen on its next check.
 */
const RequestAccessMemo = Context.Reference<Memo | undefined>('RequestAccessMemo', { defaultValue: () => undefined })

/** Runs `effect` with the actor's repeated access lookups shared between its reads. */
export const withRequestAccessMemo =
  (actor: ActorContext) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, RequestAccessMemo, { actor, members: new Map(), tasks: new Map() })

const shared = <A>(entries: Map<string, Effect.Effect<A, Error>>, key: string, lookup: Effect.Effect<A, Error>) =>
  Effect.gen(function* () {
    const found = entries.get(key)

    if (found !== undefined) return yield* found

    const once = yield* Effect.cached(lookup)

    entries.set(key, once)

    return yield* once
  })

/** The actor's membership of the Workspace, shared with its earlier and concurrent checks in this request. */
export const sharedMembership = (
  actor: ActorContext,
  workspaceId: string,
  lookup: Effect.Effect<WorkspaceAccessSnapshot, Error>
) =>
  Effect.gen(function* () {
    const memo = yield* RequestAccessMemo

    return yield* memo === undefined || memo.actor !== actor ? lookup : shared(memo.members, workspaceId, lookup)
  })

/** The Task's row, shared with this request's earlier and concurrent reads of it. */
export const sharedTaskRow = (taskId: string, lookup: Effect.Effect<typeof tasks.$inferSelect, Error>) =>
  Effect.gen(function* () {
    const memo = yield* RequestAccessMemo

    return yield* memo === undefined ? lookup : shared(memo.tasks, taskId, lookup)
  })

/** Keeps a Task row this request has already read for its later access checks. */
export const rememberTaskRow = (row: typeof tasks.$inferSelect) =>
  Effect.map(RequestAccessMemo, memo => {
    if (memo !== undefined && !memo.tasks.has(row.id)) memo.tasks.set(row.id, Effect.succeed(row))
  })
