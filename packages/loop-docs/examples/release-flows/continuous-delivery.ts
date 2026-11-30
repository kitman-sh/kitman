// #region continuous-delivery
import { loops } from '@kitman-sh/software-engineering'
import {
  bumpPolicy,
  bumpPolicyLayer,
  defineKit,
  defineLoop,
  versionScheme,
  versionSchemeLayer
} from '@kitman-sh/sdk/loop'

const release = defineLoop({
  ...loops.release,
  provide: [
    versionSchemeLayer({ ...versionScheme('semver-tags'), name: 'auto' }),
    bumpPolicyLayer({ ...bumpPolicy('conventional-commits'), name: 'outcome' })
  ]
})

export default defineKit({ loops: [release] })
// #endregion
