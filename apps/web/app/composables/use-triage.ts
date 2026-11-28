import { useAtomSet } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage } from '~/utils/kitman-atoms'
import { triageTaskAtom } from '~/utils/triage-atoms'
import { triageUndoOf, type TriageAction, type TriageUndo } from '~/utils/triage-view'

const outcome: Record<TriageAction['kind'], string> = {
  accept: 'accepted',
  decline: 'declined',
  duplicate: 'marked a duplicate',
  snooze: 'snoozed'
}

/** The last action Z or a notice's Undo takes back, shared by every Triage action bar. */
const lastUndo = shallowRef<{ readonly task: TeamTask; readonly undo: TriageUndo }>()

/** Triage actions with a notice, and undo for accept, decline and snooze. */
export function useTriage() {
  const write = useAtomSet(() => triageTaskAtom, { mode: 'promiseExit' })
  const toast = useToast()

  const send = (task: TeamTask, action: TriageAction | TriageUndo) =>
    write({ task, action }).then(exit => {
      if (Exit.isFailure(exit))
        toast.add({
          title: `${task.key} was not changed`,
          description: failureMessage(exit.cause),
          color: 'error',
          icon: 'i-lucide-circle-alert'
        })

      return Exit.isSuccess(exit)
    })

  const undo = () => {
    const last = lastUndo.value

    if (last === undefined) return Promise.resolve(false)

    lastUndo.value = undefined

    return send(last.task, last.undo)
  }

  const act = async (task: TeamTask, action: TriageAction) => {
    if (!(await send(task, action))) return false

    const undoing = triageUndoOf(task, action)

    lastUndo.value = undoing === undefined ? undefined : { task, undo: undoing }
    toast.add({
      title: `${task.key} ${outcome[action.kind]}`,
      icon: 'i-lucide-check',
      ...(undoing === undefined
        ? undefined
        : { actions: [{ label: 'Undo (Z)', color: 'neutral', variant: 'outline', onClick: () => void undo() }] })
    })

    return true
  }

  return { act, undo, unsnooze: (task: TeamTask) => send(task, { kind: 'unsnooze' }) }
}
