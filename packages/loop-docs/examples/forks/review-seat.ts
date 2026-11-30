// #region fork
import { loops, reviewSeats, ReviewSeats } from '@kitman-sh/software-engineering'
import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Layer from 'effect/Layer'

export default defineLoop({
  ...loops.review,
  agents: { ...loops.review.agents, security: 'security-reviewer' },
  provide: Layer.succeed(ReviewSeats, [
    ...reviewSeats,
    {
      name: 'security',
      skill: 'security-and-hardening',
      focus: 'Review who may read and change what the change touches.'
    }
  ])
})
// #endregion
