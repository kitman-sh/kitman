// #region release-branch-per-project
import { loops } from '@kitman-sh/software-engineering'
import { defineKit, defineLoop } from '@kitman-sh/sdk/loop'

const release = defineLoop({
  ...loops.release,
  when: (loops.release.when ?? []).map(clause => {
    if (clause.name === 'milestone') return { ...clause, values: { prerelease: 'rc', deploy: false } }

    if (clause.name === 'project') return { ...clause, values: { land: true } }

    return clause
  })
})

export default defineKit({ loops: [release] })
// #endregion
