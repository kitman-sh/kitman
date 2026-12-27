import { Atom } from '@effect/atom-vue'
import type { KitmanEffectClient, TeamTask } from '@kitman-sh/sdk/effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { innerFamily } from './inner-family'
import { kitmanRuntime, withApi } from './kitman-atoms'
import { taskKeys } from './task-atoms'
import type { TriageAction, TriageUndo } from './triage-view'

/** One Team's Triage, or every Team of mine when `teamId` is empty; snoozed Tasks only when asked for. */
export const triageAtom = Atom.family((workspaceId: string) =>
  innerFamily((teamId: string) =>
    innerFamily((includeSnoozed: boolean) =>
      kitmanRuntime
        .atom(
          withApi(api => api.listTriage(workspaceId, { ...(teamId === '' ? undefined : { teamId }), includeSnoozed }))
        )
        .pipe(
          Atom.withReactivity([
            taskKeys.triage(workspaceId),
            taskKeys.anyTask(workspaceId),
            taskKeys.workspace(workspaceId)
          ])
        )
    )
  )
)

const send = (api: KitmanEffectClient, task: TeamTask, action: TriageAction | TriageUndo) => {
  switch (action.kind) {
    case 'accept':
      return api.acceptTriageTask(
        task.workspaceId,
        task.id,
        action.stateId === undefined ? {} : { stateId: action.stateId }
      )
    case 'decline':
      return api.declineTriageTask(
        task.workspaceId,
        task.id,
        action.reason === undefined ? {} : { reason: action.reason }
      )
    case 'duplicate':
      return api.markTeamTaskDuplicate(task.workspaceId, task.id, { canonicalTaskId: action.canonicalTaskId })
    case 'snooze':
      return api.snoozeTriageTask(task.workspaceId, task.id, { until: action.until })
    case 'restore':
      return api.changeTeamTaskState(task.workspaceId, task.id, { stateId: action.state.id })
    case 'unsnooze':
      return api.unsnoozeTriageTask(task.workspaceId, task.id)
  }
}

export const triageTaskAtom = kitmanRuntime.fn(
  (input: { readonly task: TeamTask; readonly action: TriageAction | TriageUndo }) =>
    withApi(api => send(api, input.task, input.action)).pipe(
      Reactivity.mutation([
        taskKeys.triage(input.task.workspaceId),
        taskKeys.task(input.task.id),
        taskKeys.teamTasks(input.task.team.id),
        taskKeys.timeline(input.task.id)
      ])
    )
)
