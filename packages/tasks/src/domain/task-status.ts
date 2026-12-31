import { Count, projectedStatusOf } from './projected-status'
import { stateCategories } from './workflow'

/** `TaskProjectedStatus` in `@kitman/core`. */
export const TaskProjectedStatus = projectedStatusOf('task', [...stateCategories, 'needs-you'], {
  openQuestions: Count
})

export type TaskProjectedStatus = typeof TaskProjectedStatus.Type
