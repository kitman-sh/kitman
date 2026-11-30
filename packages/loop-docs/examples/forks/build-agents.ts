// #region fork
import { defineLoop } from '@kitman-sh/sdk/loop'
import { loops } from '@kitman-sh/software-engineering'

export default defineLoop({
  ...loops.build,
  agents: { ...loops.build.agents, implementer: 'careful-implementer', 'planned-implementer': 'careful-implementer' }
})
// #endregion
