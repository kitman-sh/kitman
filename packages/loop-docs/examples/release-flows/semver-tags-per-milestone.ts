// #region semver-tags-per-milestone
import { loops } from '@kitman-sh/software-engineering'
import { defineKit, defineLoop } from '@kitman-sh/sdk/loop'

const release = defineLoop({
  ...loops.release,
  when: (loops.release.when ?? []).map(clause =>
    clause.event === 'release.due' ? { ...clause, values: { scheme: 'semver-tags' } } : clause
  )
})

export default defineKit({ loops: [release] })
// #endregion
