<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TeamTaskSearchResults } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import { taskSearchAtom } from '~/utils/task-relations'
import TaskStateIcon from './TaskStateIcon.vue'

type Found = TeamTaskSearchResults['items'][number]

/** `exclude` names Tasks the picker leaves out, such as the Task it is open from. */
const props = defineProps<{
  workspaceId: string
  exclude: readonly string[]
  label: string
  icon?: string
  searchPlaceholder: string
}>()

const emit = defineEmits<{ choose: [task: Found] }>()

const open = defineModel<boolean>('open', { default: false })

const search = ref('')

const query = refDebounced(
  computed(() => search.value.trim()),
  150
)

const results = useAtomValue(() => taskSearchAtom(props.workspaceId)(query.value))

const items = computed(() =>
  (readValue(readView(results.value))?.items ?? []).filter(task => !props.exclude.includes(task.id))
)

/** The picker acts on a choice and keeps no selection, so its label stays put. */
const chosen = ref<string>()

const choose = async (id: string) => {
  const task = items.value.find(item => item.id === id)

  if (task === undefined) return
  search.value = ''
  emit('choose', task)
  await nextTick()
  chosen.value = undefined
}
</script>

<template>
  <USelectMenu
    v-model:open="open"
    v-model:search-term="search"
    :items="items"
    value-key="id"
    ignore-filter
    :placeholder="label"
    :icon="icon"
    :search-input="{ placeholder: searchPlaceholder }"
    color="neutral"
    variant="ghost"
    :ui="{ content: 'min-w-72' }"
    v-model="chosen"
    @update:model-value="choose($event as string)"
  >
    <template #item-leading="{ item }">
      <TaskStateIcon :state="item.state" />
    </template>
    <template #item-label="{ item }">
      <span class="font-mono text-xs text-muted">{{ item.key }}</span>
      {{ item.title }}
    </template>
    <template #empty>{{ query ? 'No Task matches' : 'Type a key or words of a title' }}</template>
  </USelectMenu>
</template>
