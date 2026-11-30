import * as Schema from 'effect/Schema'
import { IntegrationBranch, integrationBranch } from './activities'
import { step } from './step'

/** Reads a repository's integration branch as it is now, making it the first time. */
export const integrated = step('integrated', {
  payload: {
    repoBindingId: Schema.optional(Schema.String).annotate({
      description: "The Team's default RepoBinding when left out."
    })
  },
  success: IntegrationBranch,
  key: ({ repoBindingId }) => repoBindingId ?? 'default',
  run: ({ repoBindingId }) => integrationBranch('head', repoBindingId === undefined ? {} : { repoBindingId })
})
