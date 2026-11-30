<script setup lang="ts">
import { useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { canCreateLabel, createLabelAtom, labelsAtom } from '~/utils/labels'
import { type MenuUi, withMinWidth } from '~/utils/menu-ui'

type Labels = TeamTask['labels']

const props = defineProps<{
  workspaceId: string
  labels: Labels
  ui?: MenuUi
}>()

const emit = defineEmits<{ change: [labels: Labels] }>()

const open = defineModel<boolean>('open', { default: false })

const search = ref('')

const all = useAtomValue(() => labelsAtom(props.workspaceId))

const view = computed(() => readView(all.value))

const items = computed(() => [...(readValue(view.value)?.items ?? [])])

const empty = computed(() =>
  view.value.state === 'loading'
    ? 'Loading Labels…'
    : view.value.state === 'failed'
      ? `The Labels could not be read. ${view.value.message}`
      : 'Type to create a label'
)

const create = useAtomSet(() => createLabelAtom, { mode: 'promiseExit' })

const toast = useToast()

const choose = (ids: readonly string[]) =>
  emit(
    'change',
    items.value.filter(label => ids.includes(label.id))
  )

const add = async (name: string) => {
  const exit = await create({ workspaceId: props.workspaceId, label: { name: name.trim() } })

  if (Exit.isSuccess(exit)) {
    search.value = ''
    emit('change', [...props.labels, exit.value])
  } else
    toast.add({
      title: 'The Label was not made',
      description: failureMessage(exit.cause),
      color: 'error',
      icon: 'i-lucide-circle-alert'
    })
}
</script>

<template>
  <USelectMenu
    v-model:open="open"
    v-model:search-term="search"
    :model-value="labels.map(label => label.id)"
    :items="items"
    value-key="id"
    label-key="name"
    multiple
    :create-item="canCreateLabel(items, search) ? 'always' : false"
    :search-input="{ placeholder: 'Find or make a Label…' }"
    :loading="view.state === 'loading'"
    :ui="withMinWidth(ui, 'min-w-60')"
    @update:model-value="choose($event as string[])"
    @create="add"
  >
    <template #item-leading="{ item }">
      <span class="kitman-label-dot" :style="{ background: typeof item === 'object' && item !== null ? item.color : undefined }" />
    </template>
    <template #create-item-label="{ item }">Make Label “{{ item.trim() }}”</template>
    <template #empty>{{ empty }}</template>
    <slot />
  </USelectMenu>
</template>
