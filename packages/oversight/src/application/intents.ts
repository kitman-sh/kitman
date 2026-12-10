import * as Context from 'effect/Context'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import {
  amendIntent,
  criteriaChanged,
  describeAmendment,
  followCriteria as followedCriteria,
  holdConfigConstraints as heldConfigConstraints,
  parseConstraint,
  seedIntent,
  type Constraint,
  type ConstraintSpellingInvalid,
  type IntentAmendment
} from '../domain/intent'
import { IntentNotAmendable, NotDeliveryOwner } from './errors'
import { IntentStore, RunFacts, StandingConstraintStore, type IntentAuthor, type IntentRecord } from './ports'

/** An amendment as its Delivery Owner asks for it; a constraint is spelled as text. */
export type IntentAmendmentRequest =
  | { readonly kind: 'set_goal'; readonly goal: string }
  | { readonly kind: 'add_constraint'; readonly constraint: string }
  | { readonly kind: 'remove_constraint'; readonly id: string }
  | { readonly kind: 'edit_constraint'; readonly id: string; readonly constraint: string }
  | { readonly kind: 'set_corrections'; readonly on: boolean }

const amendmentOf = (request: IntentAmendmentRequest): Effect.Effect<IntentAmendment, ConstraintSpellingInvalid> => {
  switch (request.kind) {
    case 'add_constraint':
    case 'edit_constraint':
      return Effect.map(Effect.fromResult(parseConstraint(request.constraint)), constraint => ({
        ...request,
        constraint
      }))
    default:
      return Effect.succeed(request)
  }
}

export type IntentSeedRequest = {
  readonly runId: string
  readonly launchWords?: string
  /** As spelled at launch; see `parseConstraint`. */
  readonly launchConstraints: readonly string[]
  readonly author: IntentAuthor
}

const makeIntents = Effect.gen(function* () {
  const store = yield* IntentStore
  const facts = yield* RunFacts
  const standing = yield* StandingConstraintStore
  const now = Effect.map(DateTime.now, DateTime.toDateUtc)

  const seed = Effect.fn('Intents.seed')(function* (input: IntentSeedRequest) {
    const run = yield* facts.run(input.runId)

    const launchConstraints = yield* Effect.forEach(input.launchConstraints, spelled =>
      Effect.fromResult(parseConstraint(spelled))
    )

    const parent = run.parentRunId === undefined ? undefined : yield* store.latest(run.parentRunId)
    const parentRun = parent === undefined ? undefined : yield* facts.run(parent.runId)

    const repositoryConstraints = yield* Effect.forEach(
      run.repoBindingId === undefined ? [] : yield* standing.list(run.repoBindingId),
      constraint =>
        Effect.map(Effect.fromResult(parseConstraint(constraint.text)), spec => ({ ...spec, id: constraint.id }))
    )

    const record: IntentRecord = {
      runId: run.id,
      intent: seedIntent({
        loop: run.loop,
        ...(input.launchWords === undefined ? undefined : { launchWords: input.launchWords }),
        ...(run.task === undefined ? undefined : { task: run.task }),
        launchConstraints,
        repositoryConstraints,
        planOutOfScope: run.planOutOfScope,
        ...(run.intent === undefined ? undefined : { declared: run.intent }),
        child: run.parentRunId !== undefined,
        ...(parent === undefined ? undefined : { parent: parent.intent }),
        parentGoalPrivate: parentRun?.privateTeam === true && parentRun.teamId !== run.teamId
      }),
      change: 'Seeded',
      author: input.author,
      at: yield* now
    }

    yield* store.append(record)

    return record
  })

  const amend = Effect.fn('Intents.amend')(function* (input: {
    readonly runId: string
    readonly amendment: IntentAmendmentRequest
    readonly author: IntentAuthor
    /** The person asking, or the person a delegated agent acts for. */
    readonly userId: string
  }) {
    const amendment = yield* amendmentOf(input.amendment)

    const appended = yield* store.appendNext(input.runId, latest =>
      Effect.gen(function* () {
        const run = yield* facts.run(input.runId)

        if (run.closed) return yield* new IntentNotAmendable({ message: 'The Run is closed; start a new Run instead' })

        if (run.settled)
          return yield* new IntentNotAmendable({ message: 'The Run has settled; start a new Run instead' })

        if (run.deliveryOwnerUserId !== input.userId)
          return yield* new NotDeliveryOwner({ message: "Only the Run's Delivery Owner amends its Intent" })

        if (latest === undefined)
          return yield* new IntentNotAmendable({ message: 'The Run started before Runs had an Intent' })

        return {
          runId: run.id,
          intent: yield* Effect.fromResult(amendIntent(latest.intent, amendment)),
          change: describeAmendment(amendment),
          author: input.author,
          at: yield* now
        } satisfies IntentRecord
      })
    )

    // SAFETY: `next` above returns a record or fails.
    return appended as IntentRecord
  })

  /** Each going Run that takes its Intent from the Task gets a version holding the Task's current criteria. */
  const followCriteria = Effect.fn('Intents.followCriteria')(function* (input: {
    readonly taskId: string
    readonly acceptanceCriteria: readonly string[]
    readonly author: IntentAuthor
  }) {
    const candidates = [...(yield* facts.goingOnTask(input.taskId))].sort()

    // A candidate can end while this waits for its lock, so each is judged again under it.
    return yield* Effect.forEach(candidates, runId =>
      store.appendNext(runId, latest =>
        Effect.gen(function* () {
          const run = yield* facts.run(runId)

          const eligible =
            run.parentRunId === undefined &&
            run.taskId === input.taskId &&
            !run.settled &&
            !run.closed &&
            run.intent === 'task'

          const intent =
            !eligible || latest === undefined ? undefined : followedCriteria(latest.intent, input.acceptanceCriteria)

          if (intent === undefined) return undefined

          return { runId, intent, change: criteriaChanged, author: input.author, at: yield* now } satisfies IntentRecord
        })
      )
    ).pipe(Effect.map(appended => appended.filter(record => record !== undefined)))
  })

  /** The Intent versions of a Run and of every Run above it, whose removals a Child Run inherits at seeding. */
  const lineageHistory = Effect.fnUntraced(function* (run: { readonly id: string; readonly parentRunId?: string }) {
    const versions: IntentRecord[] = [...(yield* store.history(run.id))]
    const seen = new Set([run.id])

    for (let parentId = run.parentRunId; parentId !== undefined && !seen.has(parentId);) {
      seen.add(parentId)
      versions.push(...(yield* store.history(parentId)))
      parentId = (yield* facts.run(parentId)).parentRunId
    }

    return versions
  })

  /**
   * Holds a going Run to the constraints of the `kitman.config.ts` a Runner read at its base branch head, as the
   * repository's, and returns those it was not held to yet. A settled Run, or one older than Intents, keeps its Intent.
   */
  const holdConfigConstraints = Effect.fn('Intents.holdConfigConstraints')(function* (input: {
    readonly runId: string
    readonly file: string
    /** As spelled in the file; see `parseConstraint`. */
    readonly constraints: readonly string[]
    readonly author: IntentAuthor
  }) {
    const specs = yield* Effect.forEach(input.constraints, spelled => Effect.fromResult(parseConstraint(spelled)))
    let added: readonly Constraint[] = []

    yield* store.appendNext(input.runId, latest =>
      Effect.gen(function* () {
        const run = yield* facts.run(input.runId)

        if (run.settled || run.closed || latest === undefined) return undefined

        const earlier = yield* lineageHistory(run)

        const held = heldConfigConstraints(
          latest.intent,
          specs,
          earlier.map(record => record.intent)
        )

        if (held === undefined) return undefined

        added = held.added

        return {
          runId: run.id,
          intent: held.intent,
          change: `Held to the standing constraints of ${input.file}`,
          author: input.author,
          at: yield* now
        } satisfies IntentRecord
      })
    )

    return added
  })

  return { seed, amend, followCriteria, holdConfigConstraints, history: store.history, current: store.latest }
})

export class Intents extends Context.Service<Intents, Effect.Success<typeof makeIntents>>()('oversight/Intents') {}

export const IntentsLive = Layer.effect(Intents, makeIntents)
