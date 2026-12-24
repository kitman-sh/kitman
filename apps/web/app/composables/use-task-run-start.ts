import { useAtomSet } from '@effect/atom-vue'
import type { RunStartPreview } from '@kitman/core'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureCode, failureMessage } from '~/utils/kitman-atoms'
import { previewTaskRunAtom, startTaskRunAtom } from '~/utils/task-atoms'
import { launchNext, startedNotice, taskLaunch, type LaunchFilled } from '~/utils/task-runs'

/** Without `loop`, the Run starts the Task Type's default Loop. */
export type TaskLaunchAsk = { readonly task: TeamTask; readonly loop?: string; readonly preview: RunStartPreview }

/** Starts a Loop for a Task at once, or holds what the launch dialog must ask for first. */
export function useTaskRunStart(workspaceId: () => string) {
  const preview = useAtomSet(() => previewTaskRunAtom, { mode: 'promiseExit' })
  const launch = useAtomSet(() => startTaskRunAtom, { mode: 'promiseExit' })
  const toast = useToast()

  /** The Loop being started, while its preview or start is in flight. */
  const starting = ref<string>()

  const ask = ref<TaskLaunchAsk>()

  let opener: HTMLElement | undefined

  watch(
    ask,
    (now, before) => {
      if (now === undefined && before !== undefined && opener?.isConnected) opener.focus()
    },
    { flush: 'post' }
  )

  const failed = (title: string, message: string) =>
    toast.add({ title, description: message, color: 'error', icon: 'i-lucide-circle-alert' })

  /** Starts the Run. An `offered` refusal has its toast; the dialog, when open, shows any other's message instead. */
  const send = async (
    task: TeamTask,
    loop: string | undefined,
    title: string,
    filled: LaunchFilled = {}
  ): Promise<{ readonly message: string; readonly offered: boolean } | undefined> => {
    const exit = await launch(taskLaunch(workspaceId(), task.id, loop, filled))

    if (Exit.isFailure(exit) && failureCode(exit.cause) === 'task_blocked') {
      toast.add({
        title: `${title} did not start`,
        description: failureMessage(exit.cause),
        color: 'warning',
        icon: 'i-lucide-hourglass',
        actions: [
          {
            label: 'Start anyway',
            onClick: () => void sendSaying(task, loop, title, { ...filled, overrideBlockers: true })
          }
        ]
      })

      return { message: failureMessage(exit.cause), offered: true }
    }

    if (Exit.isFailure(exit)) return { message: failureMessage(exit.cause), offered: false }

    ask.value = undefined
    toast.add({
      ...startedNotice(title, task.key, exit.value),
      color: 'success',
      icon: 'i-lucide-play',
      actions: [
        { label: 'Open the Run', to: `/runs/${encodeURIComponent(exit.value.run.id)}` },
        ...(exit.value.reused === true
          ? [
              {
                label: 'Start a fresh one',
                onClick: () => void sendSaying(task, loop, title, { ...filled, fresh: true })
              }
            ]
          : [])
      ]
    })

    return undefined
  }

  const sendSaying = async (...sent: Parameters<typeof send>) => {
    const refused = await send(...sent)

    if (refused?.offered === false) failed('The Run could not start', refused.message)
  }

  /** Resolves to 'choose' when the Task Type's default Loop is missing, so the caller can offer the Loop menu. */
  const start = async (task: TeamTask, loop?: string): Promise<'choose' | undefined> => {
    if (starting.value !== undefined) return
    starting.value = loop ?? task.type.defaultLoop ?? ''
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined

    try {
      const previewed = await preview(taskLaunch(workspaceId(), task.id, loop))

      if (Exit.isFailure(previewed)) {
        failed('The Run could not start', failureMessage(previewed.cause))

        return
      }

      const next = launchNext(previewed.value)

      if (next.kind === 'choose') {
        failed(
          `The Loop ${task.type.name} starts is missing`,
          `“${task.type.defaultLoop ?? ''}” is no longer deployed. Choose a Loop, or change the Type's default Loop in Settings.`
        )

        return 'choose'
      }

      if (next.kind === 'ask') {
        ask.value = { task, ...(loop === undefined ? undefined : { loop }), preview: previewed.value }

        return
      }

      await sendSaying(task, loop, previewed.value.loop.title)
    } finally {
      starting.value = undefined
    }
  }

  /** Starts the Run the dialog asked about, with what it filled in. */
  const finish = (filled: LaunchFilled) =>
    ask.value === undefined
      ? Promise.resolve(undefined)
      : send(ask.value.task, ask.value.loop, ask.value.preview.loop.title, filled).then(refused => refused?.message)

  return { start, finish, starting, ask }
}
