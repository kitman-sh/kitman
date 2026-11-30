// #region kit
import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  agents: {
    reviewer: {
      extends: 'reviewer',
      harness: 'claude',
      effort: 'high',
      fallbacks: [
        { harness: 'codex', model: 'gpt-5.5' },
        { harness: 'pi', effort: 'medium' }
      ]
    }
  }
})
// #endregion
