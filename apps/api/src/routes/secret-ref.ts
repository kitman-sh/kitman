import type { SecretRefQuery } from '@kitman/core'

/** The Deploy Target a request names a Secret by, when it names one. */
export const queriedDeployTarget = ({ repoBindingId, deployTarget }: SecretRefQuery) =>
  repoBindingId === undefined || deployTarget === undefined
    ? undefined
    : { deployTarget: { repoBindingId, target: deployTarget } }
