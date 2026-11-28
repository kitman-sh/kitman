import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { parseConstraint } from '../domain/intent'
import { StandingConstraintNotFound } from './errors'
import { StandingConstraintStore } from './ports'

type Repository = { readonly workspaceId: string; readonly teamId: string | null; readonly repoBindingId: string }

const makeStandingConstraints = Effect.gen(function* () {
  const store = yield* StandingConstraintStore

  const add = Effect.fn('StandingConstraints.add')(function* (
    input: Repository & { readonly text: string; readonly addedByUserId: string }
  ) {
    yield* Effect.fromResult(parseConstraint(input.text))

    return yield* store.add({ ...input, text: input.text.trim() })
  })

  const remove = Effect.fn('StandingConstraints.remove')(function* (input: {
    readonly repoBindingId: string
    readonly id: string
  }) {
    if (!(yield* store.remove(input.repoBindingId, input.id)))
      return yield* new StandingConstraintNotFound({ message: `The repository has no standing constraint ${input.id}` })
  })

  return { list: store.list, add, remove }
})

/** A repository's standing constraints: every Run on it starts with them; Runs already admitted keep theirs. */
export class StandingConstraints extends Context.Service<
  StandingConstraints,
  Effect.Success<typeof makeStandingConstraints>
>()('oversight/StandingConstraints') {}

export const StandingConstraintsLive = Layer.effect(StandingConstraints, makeStandingConstraints)
