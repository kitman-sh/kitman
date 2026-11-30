// #region git-flow-schedule
import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  loops: [],
  schedules: {
    'weekly-release': {
      name: 'Weekly release',
      loop: 'release',
      input: { land: 'main' },
      rule: { frequency: 'weekly', daysOfWeek: [1], hour: 10, minute: 0 },
      timezone: 'Europe/Copenhagen'
    }
  }
})
// #endregion
