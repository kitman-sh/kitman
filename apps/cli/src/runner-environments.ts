import type { RunnerEnvironments, UnclaimedEnvironments } from '@kitman/core'
import { repositoryName, workKindName } from './runner-sizes'

/** The columns of `runner show` that say how many Environments a Runner lost, and why. */
export const environmentsRow = ({ since, runs, environments, lost, losses }: RunnerEnvironments) => ({
  ...(since === undefined ? undefined : { vmSince: since }),
  vmRuns: runs,
  environments,
  environmentsLost: lost,
  environmentsLostTo: Object.entries(losses)
    .flatMap(([loss, count]) => (count === 0 ? [] : [`${loss}: ${count}`]))
    .join(', ')
})

/** The column of `runner show` that lists the Environments a Runner wants or runs without a claim. */
export const unclaimedEnvironmentsRow = ({ items, hidden }: UnclaimedEnvironments) => ({
  unclaimedEnvironments: [
    ...items.map(
      ({ kind, repository, state, since }) =>
        `${workKindName(kind)} for ${repositoryName(repository)} ${state} since ${since}`
    ),
    ...(hidden === 0 ? [] : [`${hidden} in repositories you may not see`])
  ].join(', ')
})
