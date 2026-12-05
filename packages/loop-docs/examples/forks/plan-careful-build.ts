// #region fork
import { Failed, isNothingToDo, loops, Merged, steps } from '@kitman-sh/software-engineering'
import { call, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import careful from './careful-build'

export default defineLoop({
  ...loops.plan,
  calls: () => [careful],
  provide: steps.ticketBuilt.layer(({ ticket, head: { repoBindingId, branch, revision }, steer }) =>
    call('build', careful, {
      words: [ticket.title, ticket.body, ...ticket.acceptanceCriteria, ...(steer === undefined ? [] : [steer])].join(
        '\n\n'
      ),
      repoBindingId,
      branch,
      revision
    }).pipe(
      Effect.map(built =>
        isNothingToDo(built)
          ? new Merged({ repoBindingId, reason: built.summary })
          : new Merged({ repoBindingId, changeRequest: built.changeRequest })
      ),
      Effect.catchTag('ChildFailed', ({ reason }) => Effect.succeed(new Failed({ repoBindingId, reason })))
    )
  )
})
// #endregion
