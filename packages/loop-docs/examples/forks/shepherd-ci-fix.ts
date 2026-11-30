// #region fork
import { loops, steps } from '@kitman-sh/software-engineering'
import { agent, defineLoop } from '@kitman-sh/sdk/loop'

const careful = agent('implementer')

export default defineLoop({
  ...loops.shepherd,
  provide: steps.ciFixed.layer(({ pipeline }) =>
    careful('careful-fix', { prompt: `Fix ${pipeline.head} with care.`, output: steps.ciFixed.successSchema })
  )
})
// #endregion
