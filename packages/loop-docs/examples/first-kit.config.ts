// #region kit
import { defineKit } from '@kitman-sh/sdk/loop'
import secondOpinion from './loops/second-opinion'

export default defineKit({
  loops: [secondOpinion],
  schedules: {
    monday: {
      name: 'Monday fix',
      loop: 'second-opinion',
      input: { ticket: 'the oldest open bug' },
      rule: { frequency: 'weekly', daysOfWeek: [1], hour: 9, minute: 0 },
      timezone: 'Europe/London'
    }
  }
})
// #endregion
