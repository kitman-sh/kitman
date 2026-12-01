<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TaskType, TaskTypeUpdate } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { taskLoopsAtom } from '~/utils/task-atoms'
import {
  createTaskTypeAtom,
  removeTaskTypeAtom,
  setDefaultTaskTypeAtom,
  taskTypesAtom,
  updateTaskTypeAtom
} from '~/utils/task-types'

const props = defineProps<{ workspaceId: string }>()

const none = 'none'

const types = useAtomValue(() => taskTypesAtom(props.workspaceId))

const view = computed(() => readView(types.value))

const loops = useAtomValue(() => taskLoopsAtom(props.workspaceId)(''))

const registry = injectRegistry()

const reload = () => registry.refresh(taskTypesAtom(props.workspaceId))

const create = useAtomSet(() => createTaskTypeAtom, { mode: 'promiseExit' })

const update = useAtomSet(() => updateTaskTypeAtom, { mode: 'promiseExit' })

const setDefault = useAtomSet(() => setDefaultTaskTypeAtom, { mode: 'promiseExit' })

const remove = useAtomSet(() => removeTaskTypeAtom, { mode: 'promiseExit' })

const outcomeItems = [
  { label: 'No Outcome', value: none },
  { label: 'Feature', value: 'feature' },
  { label: 'Bug', value: 'bug' },
  { label: 'Refactor', value: 'refactor' },
  { label: 'Investigation', value: 'investigation' },
  { label: 'Docs', value: 'docs' },
  { label: 'Migration', value: 'migration' },
  { label: 'Performance', value: 'performance' }
] as const

type OutcomeChoice = (typeof outcomeItems)[number]['value']

const outcomeChoice = (value: string) => outcomeItems.find(item => item.value === value)?.value

const catalog = computed(() => readValue(readView(loops.value))?.items ?? [])

/** The catalog's Loops, and `current` when it no longer resolves, so the select still names it. */
const loopItems = (current: string | undefined) => [
  { label: 'No default Loop', value: none },
  ...catalog.value.map(loop => ({ label: loop.title, value: loop.id })),
  ...(current === undefined || catalog.value.some(loop => loop.id === current)
    ? []
    : [{ label: `${current} (missing)`, value: current }])
]

const error = ref('')

const report = (exit: Exit.Exit<unknown, unknown>) => {
  error.value = Exit.isFailure(exit) ? failureMessage(exit.cause) : ''

  return Exit.isSuccess(exit)
}

const typed = (event: Event) => (event.target instanceof HTMLInputElement ? event.target.value : undefined)

const saves = useRowSaves()

const change = (type: TaskType, patch: TaskTypeUpdate) =>
  void saves.track(type.id, update({ workspaceId: props.workspaceId, typeId: type.id, type: patch }).then(report))

const rename = (type: TaskType, name = '') => {
  if (name.trim() !== '' && name.trim() !== type.name) change(type, { name: name.trim() })
}

const recolour = (type: TaskType, color = type.color) => {
  if (color !== type.color) change(type, { color })
}

const setOutcome = (type: TaskType, value: string) => {
  const outcome = outcomeChoice(value)

  if (outcome !== undefined && outcome !== (type.outcome ?? none))
    change(type, { outcome: outcome === none ? null : outcome })
}

const setLoop = (type: TaskType, value: string) => {
  if (value !== (type.defaultLoop ?? none)) change(type, { defaultLoop: value === none ? null : value })
}

const makeDefault = (type: TaskType) =>
  void saves.track(type.id, setDefault({ workspaceId: props.workspaceId, typeId: type.id }).then(report))

const removing = ref<{ readonly typeId: string; replacementId: string }>()

const startRemoving = (type: TaskType, all: readonly TaskType[]) => {
  removing.value = {
    typeId: type.id,
    replacementId: (all.find(other => other.isDefault && other.id !== type.id) ?? all.find(other => other.id !== type.id))?.id ?? ''
  }
}

const keepType = (type: TaskType) => {
  removing.value = undefined

  return nextTick(() => document.querySelector<HTMLElement>(`[data-type-actions="${type.id}"]`)?.focus())
}

const removeBlocked = (type: TaskType, all: readonly TaskType[]) =>
  all.length < 2
    ? 'The Workspace needs at least one Type'
    : type.isDefault
      ? 'Make another Type the default first'
      : undefined

const typeMenu = (type: TaskType, all: readonly TaskType[], blocked = removeBlocked(type, all)) => [
  ...(type.isDefault ? [] : [[{ label: 'Make default', icon: 'i-lucide-star', onSelect: () => makeDefault(type) }]]),
  [
    {
      label: 'Remove',
      icon: 'i-lucide-trash-2',
      color: 'error' as const,
      disabled: blocked !== undefined,
      ...(blocked === undefined ? undefined : { description: blocked }),
      onSelect: () => startRemoving(type, all)
    }
  ]
]

const replacementName = (all: readonly TaskType[]) => all.find(type => type.id === removing.value?.replacementId)?.name

const destroy = async (type: TaskType) => {
  const replacementId = removing.value?.replacementId

  if (replacementId === undefined || replacementId === '') return

  if (report(await remove({ workspaceId: props.workspaceId, typeId: type.id, replacementId }))) removing.value = undefined
}

const draft = reactive<{ name: string; outcome: OutcomeChoice; loop: string }>({ name: '', outcome: none, loop: none })

const addBlocked = computed(() => (draft.name.trim() === '' ? 'Name the Type first' : undefined))

const adding = ref(false)

const add = async () => {
  const name = draft.name.trim()

  if (name === '' || adding.value) return

  adding.value = true

  const added = report(
    await create({
      workspaceId: props.workspaceId,
      type: {
        name,
        ...(draft.outcome === none ? undefined : { outcome: draft.outcome }),
        ...(draft.loop === none ? undefined : { defaultLoop: draft.loop })
      }
    })
  )

  adding.value = false

  if (added) Object.assign(draft, { name: '', outcome: none, loop: none })
}

const outcomeHelpId = useId()

const taskCount = (count: number) => (count === 1 ? '1 Task' : `${count} Tasks`)
</script>

<template>
  <div>
    <div v-if="view.state === 'loading'" class="space-y-2" role="status" aria-label="Reading the Task Types">
      <USkeleton v-for="index in 3" :key="index" class="h-9" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Task Types could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <template v-else>
      <p v-if="view.value.items.length === 0" class="text-sm text-muted">
        No Task Types yet. Add one below; the first becomes the Type new Tasks get.
      </p>
      <p :id="outcomeHelpId" class="mb-2 text-xs text-muted">
        Outcome: what a Run for the Task has to prove, such as a bug reproduced before its fix or a refactor that keeps
        behaviour.
      </p>
      <ul v-if="view.value.items.length > 0" class="kitman-settings-list" aria-label="Task Types">
        <li v-for="type in view.value.items" :key="type.id" class="kitman-task-type-row">
          <div class="kitman-task-type-fields">
            <div class="flex min-w-0 items-center gap-2 sm:col-span-2 lg:col-span-1">
              <input
                type="color"
                class="kitman-workflow-swatch"
                :value="type.color"
                :aria-label="`Colour of ${type.name}`"
                @change="recolour(type, typed($event))"
              >
              <UInput
                :model-value="type.name"
                maxlength="60"
                size="sm"
                class="min-w-0 flex-1"
                :aria-label="`Name of ${type.name}`"
                @change="rename(type, typed($event))"
              />
            </div>
            <USelect
              :model-value="type.outcome ?? none"
              :items="[...outcomeItems]"
              size="sm"
              :aria-label="`Outcome of ${type.name}`"
              :aria-describedby="outcomeHelpId"
              @update:model-value="setOutcome(type, String($event))"
            />
            <USelectMenu
              :model-value="type.defaultLoop ?? none"
              :items="loopItems(type.defaultLoop)"
              value-key="value"
              size="sm"
              :search-input="{ placeholder: 'Find a Loop…' }"
              :aria-label="`Default Loop of ${type.name}`"
              @update:model-value="setLoop(type, String($event))"
            />
            <div class="kitman-task-type-meta">
              <p class="text-xs text-muted">{{ taskCount(type.taskCount) }}</p>
              <span role="status" :aria-label="`${type.name} save status`" class="text-xs text-muted">{{
                saves.status(type.id)
              }}</span>
              <UBadge v-if="type.isDefault" label="Default" color="neutral" variant="subtle" size="sm" />
              <UDropdownMenu v-if="removing?.typeId !== type.id" :items="typeMenu(type, view.value.items)">
                <UButton
                  icon="i-lucide-ellipsis"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  :aria-label="`Actions for ${type.name}`"
                  :data-type-actions="type.id"
                />
              </UDropdownMenu>
            </div>
          </div>
          <CommonConfirmPrompt
            v-if="removing?.typeId === type.id"
            class="kitman-task-type-remove"
            :confirm-label="`Remove ${type.name}, moving ${taskCount(type.taskCount)} to ${replacementName(view.value.items) ?? '…'}`"
            :disabled="!removing.replacementId"
            disabled-reason="Choose the Type its Tasks move to first"
            @confirm="destroy(type)"
            @keep="keepType(type)"
          >
            <UFormField :label="`Move ${taskCount(type.taskCount)} to`" size="sm">
              <USelect
                v-model="removing.replacementId"
                :items="view.value.items.filter(other => other.id !== type.id).map(other => ({ label: other.name, value: other.id }))"
                size="sm"
                class="w-full sm:w-48"
                autofocus
              />
            </UFormField>
          </CommonConfirmPrompt>
        </li>
      </ul>
      <form class="kitman-task-type-add" aria-label="Add a Task Type" @submit.prevent="add">
        <UInput v-model="draft.name" maxlength="60" size="sm" placeholder="New Type name" aria-label="New Type name" />
        <USelect v-model="draft.outcome" :items="[...outcomeItems]" size="sm" aria-label="Outcome of the new Type" :aria-describedby="outcomeHelpId" />
        <USelectMenu
          v-model="draft.loop"
          :items="loopItems(undefined)"
          value-key="value"
          size="sm"
          :search-input="{ placeholder: 'Find a Loop…' }"
          aria-label="Default Loop of the new Type"
        />
        <UButton
          type="submit"
          class="lg:justify-self-end"
          label="Add Type" size="sm" variant="soft" icon="i-lucide-plus" :loading="adding" :disabled="addBlocked !== undefined" :title="addBlocked" />
      </form>
    </template>
    <UAlert
      v-if="view.state === 'stale'"
      class="mt-3"
      color="warning"
      variant="soft"
      title="Showing the Task Types as last read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <UAlert v-if="error" class="mt-3" color="error" variant="soft" title="Not saved" :description="error" role="alert" />
  </div>
</template>
