// #region calendar-releases
import { loops } from '@kitman-sh/software-engineering'
import { defineKit, defineLoop, versionScheme, versionSchemeLayer } from '@kitman-sh/sdk/loop'

const release = defineLoop({
  ...loops.release,
  provide: versionSchemeLayer({ ...versionScheme('calver', { calverFormat: 'YYYY.0M.MICRO' }), name: 'auto' })
})

export default defineKit({
  loops: [release],
  schedules: {
    'weekly-release': {
      name: 'Weekly release',
      loop: 'release',
      input: {},
      rule: { frequency: 'weekly', daysOfWeek: [1], hour: 10, minute: 0 },
      timezone: 'Europe/Copenhagen'
    }
  }
})
// #endregion
