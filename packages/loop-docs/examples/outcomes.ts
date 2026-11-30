import * as Effect from 'effect/Effect'
import { steps } from '@kitman-sh/software-engineering'
import { checked, fixed } from './loops/fix'

export const fixedAndChecked = (ticket: string) =>
  // #region catch-tags
  fixed({ ticket }).pipe(
    Effect.flatMap(() => checked({})),
    Effect.map(passed => ({ status: 'fixed', detail: passed.revision })),
    Effect.catchTags({
      CannotFix: ({ reason }) => Effect.succeed({ status: 'not_fixed', detail: reason }),
      ChecksFailed: ({ failed }) => Effect.succeed({ status: 'red', detail: failed.join(', ') })
    })
  )
// #endregion

export const tidiedOrNot = (words: string) =>
  Effect.gen(function* () {
    // #region results
    const result = yield* steps.tidied({ words })

    if (result._tag === 'NothingWorthIt') return { status: 'nothing_worth_it', summary: result.summary }

    return { status: 'tidied', summary: result.summary }
    // #endregion
  })
