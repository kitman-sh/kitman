import type { DeployedByRelease } from '@kitman-sh/sdk/loop'

/** A phrase describing a later Release that already deployed a merge revision to the same target. */
export const deployedByWords = (deployedBy: DeployedByRelease) =>
  `a later Release${deployedBy.runId === undefined ? '' : ` Run ${deployedBy.runId}`} (${deployedBy.tag}) already deployed this merge to ${deployedBy.target}`

/** A sentence telling a person or agent that a later Release already deployed a merge revision to the same target. */
export const deployedByLine = (deployedBy: DeployedByRelease) =>
  `A later Release${deployedBy.runId === undefined ? '' : ` Run ${deployedBy.runId}`} (${deployedBy.tag}) already deployed this merge to ${deployedBy.target}.`
