<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import { taskTypesAtom } from '~/utils/task-types'

const props = defineProps<{ workspaceId: string; typeId?: string | undefined }>()

const emit = defineEmits<{ change: [type: TeamTask['type']] }>()

const open = defineModel<boolean>('open', { default: false })

const types = useAtomValue(() => taskTypesAtom(props.workspaceId))

const items = computed(() =>
  (readValue(readView(types.value))?.items ?? []).map(({ isDefault: _, taskCount: __, ...type }) => type)
)

const choose = (typeId: string) => {
  const type = items.value.find(item => item.id === typeId)

  if (type !== undefined && type.id !== props.typeId) emit('change', type)
}
</script>

<template>
  <USelectMenu
    v-model:open="open"
    :model-value="typeId"
    :items="items"
    value-key="id"
    label-key="name"
    :search-input="{ placeholder: 'Set Type…' }"
    @update:model-value="choose(String($event))"
  >
    <template #item-leading="{ item }">
      <span class="kitman-label-dot" :style="{ background: typeof item === 'object' && item !== null ? item.color : undefined }" />
    </template>
    <slot />
  </USelectMenu>
</template>
