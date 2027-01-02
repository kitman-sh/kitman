import * as Schema from 'effect/Schema'
import type { TaskId } from './ids'
import { missionDone, taskClosed, type MissionTask } from './mission'

/** Whether a Mission holds no Task, its done-when holds, or neither, whatever its status. */
export const MissionWork = Schema.Literals(['empty', 'open', 'done'])

export type MissionWork = typeof MissionWork.Type

/** When a Mission's work entered its kind; none when Kitman does not know. */
export type EnteredWork = { readonly kind: MissionWork; readonly since?: Date | undefined }

/** As completing the Mission decides it: by its gate Task when it has one, else by whether every Task is closed. */
export const missionWork = (gateTaskId: TaskId | undefined, tasks: readonly MissionTask[]): MissionWork => {
  if (tasks.length === 0) return 'empty'

  const done = gateTaskId === undefined ? tasks.every(taskClosed) : missionDone(gateTaskId, tasks).done

  return done ? 'done' : 'open'
}

/** The work once it is found to be `kind`, entered at `at` unless it was that already. */
export const workEntered = (recorded: EnteredWork | undefined, kind: MissionWork, at: Date): EnteredWork => {
  if (recorded === undefined) return { kind }

  if (recorded.kind === kind) return recorded

  return { kind, since: recorded.since !== undefined && recorded.since > at ? recorded.since : at }
}

/** When a Task entered its state category, and when the last full Release that holds its merged changes was created. */
export type ClosedTask = Pick<MissionTask, 'stateCategory'> & {
  readonly categorySince?: Date | undefined
  readonly releasedAt?: Date | undefined
}

/** When the last of a Mission's closed Tasks closed; a canceled or duplicate one closed whatever it merged. */
export const lastClosing = (tasks: readonly ClosedTask[]) =>
  tasks
    .flatMap(task => [task.categorySince, task.stateCategory === 'completed' ? task.releasedAt : undefined])
    .reduce<Date | undefined>(
      (last, at) => (at !== undefined && (last === undefined || at > last) ? at : last),
      undefined
    )
