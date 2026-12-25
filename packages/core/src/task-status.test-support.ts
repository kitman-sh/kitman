import { projectTaskStatus, type TaskStatusInput } from './task-status'

/** The status of a Task in `state` that nothing holds and no Run works on. */
export const shownTaskStatus = ({ name, category }: TaskStatusInput['state']) =>
  projectTaskStatus({ state: { name, category }, categorySince: null })
