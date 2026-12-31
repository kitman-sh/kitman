import * as Schema from 'effect/Schema'
import {
  RunnerProjectedStatus,
  RunProjectedStatus,
  TaskProjectedStatus,
  type ProjectedStatus
} from './projected-status'

/** The current status of the entity an Inbox or Review row is about; empty when it is about no Run, Task or Runner. */
export const RowSubject = Schema.Struct({
  run: Schema.optionalKey(RunProjectedStatus),
  task: Schema.optionalKey(TaskProjectedStatus),
  runner: Schema.optionalKey(RunnerProjectedStatus)
})

export type RowSubject = (typeof RowSubject)['Type']

/** The one status a row draws; undefined when it has none, and then a client draws the row's kind instead. */
export const rowStatus = (subject: RowSubject): ProjectedStatus | undefined =>
  subject.run ?? subject.task ?? subject.runner
