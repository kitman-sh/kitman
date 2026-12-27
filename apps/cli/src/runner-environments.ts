import type { RunnerEnvironments } from '@kitman/core'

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
