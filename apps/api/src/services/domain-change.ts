import { InternalError } from '../http-error'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { LiveEvent } from '@kitman/core'
import * as Effect from 'effect/Effect'
import type { ActorContext } from '../auth/actor-context'
import {
  appendTaskContextPackInvalidations,
  appendTeamContextPackInvalidations,
  type ContextInvalidationChange,
  type ContextInvalidationTask
} from './context-pack-invalidation'
import type { LiveEventServiceValue, LiveEventTransaction } from './live-event.service'

type DomainChangeOutcome<Result> = {
  readonly result: Result
  readonly events: readonly LiveEvent[]
  readonly invalidations?: readonly DomainChangeInvalidation[]
}

export type DomainChangeTransaction = LiveEventTransaction

export type DomainChangeInvalidation =
  | {
      readonly kind: 'task'
      readonly task: ContextInvalidationTask
      readonly change: ContextInvalidationChange
      readonly time?: Date
    }
  | {
      readonly kind: 'team'
      readonly workspaceId: string
      readonly teamId: string
      readonly change: ContextInvalidationChange
      readonly time?: Date
    }

type DomainChange<Result> = {
  readonly actor?: ActorContext
  readonly change?: ContextInvalidationChange | ((result: Result) => ContextInvalidationChange)
  readonly taskContext?: ContextInvalidationTask
  readonly time?: Date
  readonly mutate: (transaction: DomainChangeTransaction) => Effect.Effect<DomainChangeOutcome<Result>, Error>
}

type TaskContextInvalidation = {
  readonly actor: ActorContext
  readonly taskContext: ContextInvalidationTask
  readonly change: ContextInvalidationChange
  readonly time?: Date
}

type TaskContextInvalidator = (
  input: Parameters<typeof appendTaskContextPackInvalidations>[0]
) => Effect.Effect<unknown, Error>

type TeamContextInvalidator = (
  input: Parameters<typeof appendTeamContextPackInvalidations>[0]
) => Effect.Effect<unknown, Error>

export function createDomainChangeModule(
  liveEvents: Pick<LiveEventServiceValue, 'withTransaction'>,
  dependencies: {
    readonly invalidateTaskContext?: TaskContextInvalidator
    readonly invalidateTeamContext?: TeamContextInvalidator
  } = {}
) {
  const appendTaskInvalidations = dependencies.invalidateTaskContext ?? appendTaskContextPackInvalidations
  const appendTeamInvalidations = dependencies.invalidateTeamContext ?? appendTeamContextPackInvalidations

  const withTransaction = <Result>(operation: (transaction: DomainChangeTransaction) => Effect.Effect<Result, Error>) =>
    liveEvents.withTransaction(operation)

  const publish = <Result>(
    definition: Omit<DomainChange<Result>, 'mutate'>,
    transaction: LiveEventTransaction,
    outcome: DomainChangeOutcome<Result>
  ) =>
    Effect.gen(function* () {
      if (outcome.events.length === 0)
        return yield* new InternalError({ message: 'Domain change must emit at least one durable event' })

      yield* transaction.appendMany(outcome.events)

      if (definition.taskContext !== undefined) {
        if (definition.actor === undefined)
          return yield* new InternalError({ message: 'Task context invalidation requires an actor' })

        if (definition.change === undefined)
          return yield* new InternalError({ message: 'Task context invalidation requires change metadata' })
        const change = RuntimeType.isFunction(definition.change) ? definition.change(outcome.result) : definition.change
        yield* appendTaskInvalidations({
          db: transaction.db,
          append: transaction.append,
          appendMany: transaction.appendMany,
          actor: definition.actor,
          task: definition.taskContext,
          change,
          ...(definition.time === undefined ? undefined : { time: definition.time })
        })
      }

      const invalidations = outcome.invalidations ?? []

      if (invalidations.length > 0) {
        const actor = definition.actor

        if (actor === undefined) return yield* new InternalError({ message: 'Context invalidation requires an actor' })

        yield* Effect.forEach(
          invalidations,
          invalidation =>
            invalidation.kind === 'task'
              ? appendTaskInvalidations({
                  db: transaction.db,
                  append: transaction.append,
                  appendMany: transaction.appendMany,
                  actor,
                  task: invalidation.task,
                  change: invalidation.change,
                  ...(invalidation.time === undefined ? undefined : { time: invalidation.time })
                })
              : appendTeamInvalidations({
                  db: transaction.db,
                  append: transaction.append,
                  appendMany: transaction.appendMany,
                  actor,
                  workspaceId: invalidation.workspaceId,
                  teamId: invalidation.teamId,
                  change: invalidation.change,
                  ...(invalidation.time === undefined ? undefined : { time: invalidation.time })
                }),
          { concurrency: 1 }
        )
      }

      return outcome.result
    })

  const commit = <Result>(definition: DomainChange<Result>) =>
    withTransaction(transaction =>
      Effect.gen(function* () {
        const outcome = yield* definition.mutate(transaction)

        return yield* publish(definition, transaction, outcome)
      })
    )

  const commitOptional = <Result>(
    definition: Omit<DomainChange<Result>, 'mutate'> & {
      readonly mutate: (
        transaction: DomainChangeTransaction
      ) => Effect.Effect<DomainChangeOutcome<Result> | undefined, Error>
    }
  ) =>
    withTransaction(transaction =>
      Effect.gen(function* () {
        const outcome = yield* definition.mutate(transaction)

        if (outcome === undefined) return

        return yield* publish(definition, transaction, outcome)
      })
    )

  const invalidateTaskContext = (definition: TaskContextInvalidation) =>
    withTransaction(({ db, append, appendMany }) =>
      appendTaskInvalidations({
        db,
        append,
        appendMany,
        actor: definition.actor,
        task: definition.taskContext,
        change: definition.change,
        ...(definition.time === undefined ? undefined : { time: definition.time })
      }).pipe(Effect.asVoid)
    )

  return { withTransaction, commit, commitOptional, invalidateTaskContext } as const
}
