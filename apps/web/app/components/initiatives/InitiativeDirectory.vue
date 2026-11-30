<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { initiativesAtom } from '~/utils/initiatives'
import { readView } from '~/utils/kitman-atoms'
import InitiativeCard from './InitiativeCard.vue'

const props = defineProps<{ workspaceId: string }>()

const emit = defineEmits<{ create: [] }>()

const initiatives = useAtomValue(() => initiativesAtom(props.workspaceId))

const view = computed(() => readView(initiatives.value))

const registry = injectRegistry()

const reload = () => registry.refresh(initiativesAtom(props.workspaceId))

const people = useWorkspacePeople(() => props.workspaceId)

const nameOf = (userId: string | undefined) =>
  userId === undefined ? undefined : (people.value.find(person => person.id === userId)?.name ?? 'Someone')
</script>

<template>
  <div class="space-y-4">
    <div v-if="view.state === 'loading'" class="space-y-3" aria-busy="true" aria-label="Loading Initiatives">
      <USkeleton v-for="index in 2" :key="index" class="h-40" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Initiatives could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <UEmpty
      v-else-if="view.value.items.length === 0"
      icon="i-lucide-flag"
      title="No Initiatives yet"
      description="An Initiative groups Projects under one goal, so leadership can follow progress without opening a Task."
      :actions="[{ label: 'New initiative', icon: 'i-lucide-plus', variant: 'soft', onClick: () => emit('create') }]"
    />
    <template v-else>
      <UAlert
        v-if="view.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        title="Showing Initiatives as last read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      />
      <InitiativeCard
        v-for="initiative in view.value.items"
        :key="initiative.id"
        :initiative="initiative"
        :name-of="nameOf"
      />
    </template>
  </div>
</template>
