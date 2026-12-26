<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { visionsAtom } from '~/utils/visions'
import { readView } from '~/utils/kitman-atoms'
import VisionCard from './VisionCard.vue'

const props = defineProps<{ workspaceId: string }>()

const emit = defineEmits<{ create: [] }>()

const visions = useAtomValue(() => visionsAtom(props.workspaceId))

const view = computed(() => readView(visions.value))

const registry = injectRegistry()

const reload = () => registry.refresh(visionsAtom(props.workspaceId))

const people = useWorkspacePeople(() => props.workspaceId)

const nameOf = (userId: string | undefined) =>
  userId === undefined ? undefined : (people.value.find(person => person.id === userId)?.name ?? 'Someone')
</script>

<template>
  <div class="space-y-4">
    <div v-if="view.state === 'loading'" class="space-y-3" aria-busy="true" aria-label="Loading Visions">
      <USkeleton v-for="index in 2" :key="index" class="h-40" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Visions could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <UEmpty
      v-else-if="view.value.items.length === 0"
      title="No Visions yet"
      :description="`A Vision groups ${missionCopy.plural} under one goal, so leadership can follow progress without opening a Task.`"
      :actions="[{ label: 'New vision', icon: 'i-lucide-plus', variant: 'soft', onClick: () => emit('create') }]"
    >
      <template #leading><CommonKitman class="kitman-empty-dog wag-slow blink" /></template>
    </UEmpty>
    <template v-else>
      <UAlert
        v-if="view.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        title="Showing Visions as last read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      />
      <VisionCard
        v-for="vision in view.value.items"
        :key="vision.id"
        :vision="vision"
        :name-of="nameOf"
      />
    </template>
  </div>
</template>
