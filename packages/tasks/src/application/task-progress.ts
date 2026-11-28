import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { milestoneState, type TaskId, type TaskMilestone } from '../domain'
import { type MilestoneSource, TaskRepository, TeamRepository, WorkTransaction } from './ports'
import { TaskCommands } from './task-commands'

/** The port orchestration calls as a Task's work reaches milestones, inside the transaction that records them. */
export class TaskProgress extends Context.Service<
  TaskProgress,
  {
    /**
     * Moves the Task to the state its Team maps the milestone to, once per Task, source and milestone, with the source
     * as the cause. True when it moved.
     */
    readonly applyMilestone: (input: {
      readonly taskId: TaskId
      readonly milestone: TaskMilestone
      readonly source: MilestoneSource
    }) => Effect.Effect<boolean>
  }
>()('@kitman/tasks/TaskProgress') {}

export const TaskProgressLive = Layer.effect(
  TaskProgress,
  Effect.gen(function* () {
    const tasks = yield* TaskRepository
    const teams = yield* TeamRepository
    const commands = yield* TaskCommands
    const transaction = yield* WorkTransaction

    return TaskProgress.of({
      applyMilestone: Effect.fn('TaskProgress.applyMilestone')(function* ({ taskId, milestone, source }) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const task = Option.getOrUndefined(yield* tasks.find(taskId))

            if (task === undefined || !(yield* tasks.claimMilestone({ taskId, milestone, source }))) return false
            const team = Option.getOrUndefined(yield* teams.find(task.teamId))
            const stateId = team === undefined ? undefined : milestoneState(team, task, milestone)

            if (stateId === undefined) return false

            yield* commands
              .changeState({
                workspaceId: task.workspaceId,
                taskId,
                stateId,
                ...(source.kind === 'run'
                  ? {
                      actor: { type: 'agent', id: `run:${source.id}` },
                      cause: { kind: 'run', runId: source.id, milestone }
                    }
                  : {
                      actor: { type: 'system', id: `change_request:${source.id}` },
                      cause: { kind: 'change_request', changeRequestId: source.id, milestone }
                    })
              })
              .pipe(Effect.orDie)

            return true
          })
        )
      })
    })
  })
)
