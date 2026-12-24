<script setup lang="ts">
import { AsyncResult, Atom, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { ProgramLoopList, TaskAgent } from '@kitman/core'
import type { KitmanClientError, TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { assigneeMenu, type AssigneeOption } from '~/utils/assignee-menu'
import { failureCode, failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { type MenuUi, withMinWidth } from '~/utils/menu-ui'
import { assignTaskLoopAtom, startTaskRunAtom, stopTaskAgentAtom, taskLoopsAtom } from '~/utils/task-atoms'
import { startedNotice, taskLaunch } from '~/utils/task-runs'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  workspaceId: string
  task: TeamTask
  people: readonly { readonly id: string; readonly name: string; readonly email: string }[]
  agent?: TaskAgent | undefined
  ui?: MenuUi
}>()

const emit = defineEmits<{ assign: [assigneeId: string | undefined] }>()

const open = defineModel<boolean>('open', { default: false })

const query = ref('')

const closed = Atom.make(AsyncResult.initial<ProgramLoopList, KitmanClientError>(true))

/** Read only while open: every row has this menu. */
const loops = useAtomValue(() => (open.value ? taskLoopsAtom(props.workspaceId)(props.task.team.id) : closed))

const loopsView = computed(() => readView(loops.value))

const groups = computed(() =>
  assigneeMenu({
    people: props.people,
    loops: readValue(loopsView.value)?.items ?? [],
    teamId: props.task.team.id,
    typeLoop: props.task.type.defaultLoop,
    agent: props.agent,
    query: query.value
  })
)

const valueOf = (option: AssigneeOption) =>
  option.kind === 'nobody' ? 'nobody' : option.kind === 'stop' ? `stop:${option.runId}` : `${option.kind}:${option.id}`

const options = computed(() => new Map(groups.value.flatMap(group => group.options.map(option => [valueOf(option), option]))))

const items = computed(() =>
  groups.value.map(group => [
    { type: 'label' as const, label: group.label, value: `group:${group.id}` },
    ...group.options.map(option => ({
      label: option.label,
      value: valueOf(option),
      icon:
        option.kind === 'stop'
          ? 'i-lucide-circle-stop'
          : option.kind === 'loop'
            ? 'i-lucide-bot'
            : option.kind === 'nobody'
              ? 'i-lucide-circle-user-round'
              : 'i-lucide-user-round',
      ...(option.kind === 'loop' && option.hint !== undefined ? { suffix: option.hint } : undefined),
      ...(option.kind === 'loop' && option.disabled === true ? { disabled: true } : undefined)
    }))
  ])
)

/** Reka puts content attributes on the listbox; a literal would fail Nuxt UI's prop type. */
const content = { side: 'bottom' as const, 'aria-label': 'Assign to a person or a Loop' }

const toast = useToast()

const assignLoop = useAtomSet(() => assignTaskLoopAtom, { mode: 'promiseExit' })

const stopAgent = useAtomSet(() => stopTaskAgentAtom, { mode: 'promiseExit' })

const startRun = useAtomSet(() => startTaskRunAtom, { mode: 'promiseExit' })

const stopping = ref<string>()

const stopPending = ref(false)

const menu = useTemplateRef<{ triggerRef?: HTMLElement }>('menu')

const keepWorking = () => {
  stopping.value = undefined

  return nextTick(() => menu.value?.triggerRef?.focus())
}

const choose = async (value: string) => {
  const option = options.value.get(value)

  query.value = ''

  if (option === undefined) return

  if (option.kind === 'nobody') return emit('assign', undefined)

  if (option.kind === 'person') return option.id === props.task.assigneeId ? undefined : emit('assign', option.id)

  if (option.kind === 'stop') {
    stopping.value = option.runId

    return
  }

  await handTo(option)
}

const handTo = async (option: { readonly id: string; readonly label: string }, overrideBlockers?: true) => {
  const exit = await assignLoop({
    workspaceId: props.workspaceId,
    taskId: props.task.id,
    loop: option.id,
    ...(overrideBlockers === undefined ? undefined : { overrideBlockers })
  })

  if (Exit.isFailure(exit)) {
    const blocked = failureCode(exit.cause) === 'task_blocked'

    return toast.add({
      title: `${props.task.key} was not handed to ${option.label}`,
      description: failureMessage(exit.cause),
      color: blocked ? 'warning' : 'error',
      icon: blocked ? 'i-lucide-hourglass' : 'i-lucide-circle-alert',
      ...(blocked ? { actions: [{ label: 'Start anyway', onClick: () => void handTo(option, true) }] } : undefined)
    })
  }

  toast.add({
    ...(exit.value.reused === true
      ? startedNotice(option.label, props.task.key, exit.value)
      : { title: `${option.label} started on ${props.task.key}`, description: 'You stay the assignee and own its Run.' }),
    color: 'success',
    icon: 'i-lucide-bot',
    actions: [
      { label: 'Open the Run', to: `/runs/${encodeURIComponent(exit.value.run.id)}` },
      ...(exit.value.reused === true ? [{ label: 'Start a fresh one', onClick: () => void startFresh(option) }] : [])
    ]
  })
}

/** Starts a second Run of the Loop beside the one already going, as asked. */
const startFresh = async (option: { readonly id: string; readonly label: string }, overrideBlockers?: true) => {
  const exit = await startRun(
    taskLaunch(props.workspaceId, props.task.id, option.id, {
      fresh: true,
      ...(overrideBlockers === undefined ? undefined : { overrideBlockers })
    })
  )

  if (Exit.isFailure(exit)) {
    const blocked = failureCode(exit.cause) === 'task_blocked'

    return toast.add({
      title: `${option.label} did not start on ${props.task.key}`,
      description: failureMessage(exit.cause),
      color: blocked ? 'warning' : 'error',
      icon: blocked ? 'i-lucide-hourglass' : 'i-lucide-circle-alert',
      ...(blocked ? { actions: [{ label: 'Start anyway', onClick: () => void startFresh(option, true) }] } : undefined)
    })
  }

  toast.add({
    ...startedNotice(option.label, props.task.key, exit.value),
    color: 'success',
    icon: 'i-lucide-bot',
    actions: [{ label: 'Open the Run', to: `/runs/${encodeURIComponent(exit.value.run.id)}` }]
  })
}

const confirmStop = async () => {
  const runId = stopping.value

  if (runId === undefined) return

  stopPending.value = true

  const exit = await stopAgent({ workspaceId: props.workspaceId, taskId: props.task.id, runId })

  stopPending.value = false
  await keepWorking()

  if (Exit.isFailure(exit))
    toast.add({
      title: 'The agent was not stopped',
      description: failureMessage(exit.cause),
      color: 'error',
      icon: 'i-lucide-circle-alert'
    })
}
</script>

<template>
  <CommonConfirmPrompt
    v-if="stopping !== undefined"
    :confirm-label="`Stop the ${agent?.loop.title ?? ''} agent on ${task.key}, with its Run and Steps`"
    note="The assignee stays as it is."
    :loading="stopPending"
    @confirm="confirmStop"
    @keep="keepWorking"
  />
  <USelectMenu
    v-else
    ref="menu"
    v-bind="$attrs"
    v-model:open="open"
    v-model:search-term="query"
    :model-value="task.assigneeId === undefined ? 'nobody' : `person:${task.assigneeId}`"
    :items="items"
    value-key="value"
    ignore-filter
    :loading="loopsView.state === 'loading' && open"
    :search-input="{ placeholder: 'Assign to a person or a Loop…' }"
    :content="content"
    :ui="withMinWidth(ui, 'min-w-72')"
    @update:model-value="choose(String($event))"
  >
    <slot />
    <template #empty>
      <span class="text-sm text-muted">No person or Loop matches.</span>
    </template>
  </USelectMenu>
</template>
