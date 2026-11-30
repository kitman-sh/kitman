// #region fork
import { defineLoop } from '@kitman-sh/sdk/loop'
import { loops, steps } from '@kitman-sh/software-engineering'

const shippedTidied = steps.tidied.run.defaultValue()

export default defineLoop({
  ...loops.tidy,
  provide: steps.tidied.layer(payload =>
    shippedTidied({ ...payload, words: `${payload.words ?? 'Anywhere'}, outside the generated code` })
  )
})
// #endregion
