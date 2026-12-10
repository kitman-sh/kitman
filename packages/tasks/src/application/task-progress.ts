import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import {
  completedState,
  milestoneState,
  reopenedState,
  type TaskId,
  type TaskMilestone,
  type WorkflowState
} from '../domain'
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
    /**
     * Moves the Task back to its Team's first started state, as the Run `runId` reverted its merged change. The state it
     * moved to; none when it was there already, or was canceled or made a duplicate.
     */
    readonly reopen: (input: {
      readonly taskId: TaskId
      readonly runId: string
    }) => Effect.Effect<WorkflowState | undefined>
    /**
     * Moves the Task to its Team's first completed state, by `actor`. False when it is completed, canceled or a duplicate
     * already, or its Team has no completed state.
     */
    readonly complete: (input: {
      readonly taskId: TaskId
      readonly actor: { readonly type: 'system'; readonly id: string }
    }) => Effect.Effect<boolean>
  }
>()('@kitman/tasks/TaskProgress') {}

const movedBy = (source: MilestoneSource, milestone: TaskMilestone) => {
  switch (source.kind) {
    case 'run':
      return {
        actor: { type: 'agent', id: `run:${source.id}` },
        cause: { kind: 'run', runId: source.id, milestone }
      } as const
    case 'change_request':
      return {
        actor: { type: 'system', id: `change_request:${source.id}` },
        cause: { kind: 'change_request', changeRequestId: source.id, milestone }
      } as const
    case 'release':
      return {
        actor: { type: 'system', id: `release:${source.id}` },
        cause: { kind: 'release', releaseId: source.id, milestone }
      } as const
  }
}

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
              .changeState({ workspaceId: task.workspaceId, taskId, stateId, ...movedBy(source, milestone) })
              .pipe(Effect.orDie)

            return true
          })
        )
      }),
      reopen: Effect.fn('TaskProgress.reopen')(function* ({ taskId, runId }) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const task = Option.getOrUndefined(yield* tasks.find(taskId))
            const team = task === undefined ? undefined : Option.getOrUndefined(yield* teams.find(task.teamId))
            const state = task === undefined || team === undefined ? undefined : reopenedState(team, task)

            if (task === undefined || state === undefined) return undefined

            yield* commands
              .changeState({
                workspaceId: task.workspaceId,
                taskId,
                stateId: state.id,
                actor: { type: 'agent', id: `run:${runId}` },
                cause: { kind: 'run', runId }
              })
              .pipe(Effect.orDie)

            return state
          })
        )
      }),
      complete: Effect.fn('TaskProgress.complete')(function* ({ taskId, actor }) {
        return yield* transaction.run(
          Effect.gen(function* () {
            const task = Option.getOrUndefined(yield* tasks.find(taskId))
            const team = task === undefined ? undefined : Option.getOrUndefined(yield* teams.find(task.teamId))
            const state = task === undefined || team === undefined ? undefined : completedState(team, task)

            if (task === undefined || state === undefined) return false

            yield* commands
              .changeState({
                workspaceId: task.workspaceId,
                taskId,
                stateId: state.id,
                actor,
                cause: { kind: 'system' }
              })
              .pipe(Effect.orDie)

            return true
          })
        )
      })
    })
  })
)
