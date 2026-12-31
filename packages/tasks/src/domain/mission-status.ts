import * as Schema from 'effect/Schema'
import { Count, projectedStatusOf } from './projected-status'

/** `MissionProjectedStatus` in `@kitman/core`. */
export const MissionProjectedStatus = projectedStatusOf(
  'mission',
  [
    'planned',
    'on-track',
    'at-risk',
    'off-track',
    'no-update',
    'ready-to-complete',
    'empty',
    'paused',
    'canceled',
    'completed'
  ],
  {
    tasksDone: Count,
    tasksTotal: Count,
    waitingForRelease: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
  }
)

export type MissionProjectedStatus = typeof MissionProjectedStatus.Type
