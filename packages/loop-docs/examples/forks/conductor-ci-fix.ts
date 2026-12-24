// #region fork
import { CiFix, loops, steps } from '@kitman-sh/software-engineering'
import { agent, defineLoop } from '@kitman-sh/sdk/loop'

const careful = agent('implementer')

export default defineLoop({
  ...loops.conductor,
  provide: steps.ciFixed.layer(({ pipeline }) =>
    careful('careful-fix', { prompt: `Fix ${pipeline.head} with care.`, output: CiFix })
  )
})
// #endregion
