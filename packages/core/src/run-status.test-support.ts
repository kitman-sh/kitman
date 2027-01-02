import type { RunDisplayState } from './run-display-state'
import { projectedStatusRoles, type RunProjectedStatus } from './projected-status'
import { runDisplayLabels } from './run-display'

export const shownRunStatus = (
  kind: RunDisplayState = 'running',
  fields: Partial<RunProjectedStatus> = {}
): RunProjectedStatus => ({
  entity: 'run',
  kind,
  role: projectedStatusRoles.run[kind],
  word: runDisplayLabels[kind],
  since: null,
  facts: { retries: 0 },
  ...fields
})
