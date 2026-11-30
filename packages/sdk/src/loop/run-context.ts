import { RunContext } from '@kitman/core/run-context'
import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'

export { Continuing, RunContext, RunStarter } from '@kitman/core/run-context'

/** What was true of the Run when Kitman admitted it; a replay reads the same. */
export class LoopRunContext extends Context.Service<LoopRunContext, RunContext>()('@kitman-sh/sdk/loop/RunContext') {}

/** The Run's Task, Project, Milestone, Team, repository, branches, starter and release trigger, read with `yield*`. */
export const runContext: Effect.Effect<RunContext, never, LoopRunContext> = LoopRunContext

/** The fields a Run may lack, as one with no Task does. */
type AbsentField = {
  readonly [Field in keyof RunContext]-?: undefined extends RunContext[Field] ? Field : never
}[keyof RunContext]

/** A context some of whose fields were given, as `undefined` for one the Run lacks; reading one left out throws `missing(field)`. */
export type PartialRunContext = { readonly [Field in AbsentField]?: RunContext[Field] | undefined } & {
  readonly [Field in Exclude<keyof RunContext, AbsentField>]?: RunContext[Field]
}

/** `given` as a Run's context, which throws `missing(field)` when a Loop reads a field it left out. */
export const partialRunContext = (given: PartialRunContext, missing: (field: string) => string): RunContext => {
  const fields: { readonly [field: string]: RunContext[keyof RunContext] | undefined } = given
  const context = {}

  for (const field of Object.keys(RunContext.fields))
    Object.defineProperty(context, field, {
      enumerable: Object.hasOwn(fields, field),
      get: () => {
        if (!Object.hasOwn(fields, field)) throw new Error(missing(field))

        return fields[field]
      }
    })

  // SAFETY: each field is one `given` has, or throws when read, so no read sees a field the Run lacks as present.
  return context as RunContext
}
