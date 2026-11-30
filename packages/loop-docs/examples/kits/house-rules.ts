// #region kit
import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  agents: {
    reviewer: {
      extends: 'reviewer',
      instructions: `## House rules
Never approve a migration that edits a released one.`,
      effort: 'high'
    }
  }
})
// #endregion
