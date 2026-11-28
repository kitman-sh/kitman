<script setup lang="ts">
import type { TeamList } from '@kitman-sh/sdk/effect'
import type { VNode } from 'vue'

const props = defineProps<{ workspaceId: string; teamKey: string; path: string }>()

defineSlots<{ default: (props: { team: TeamList['items'][number] }) => VNode[] }>()

const view = useTeamByKey(
  () => props.workspaceId,
  () => props.teamKey,
  key => `/work/teams/${encodeURIComponent(key)}${props.path}`
)

useSeoMeta({ title: () => (view.value.state === 'ready' && view.value.value ? view.value.value.name : 'Team') })
</script>

<template>
  <div v-if="view.state === 'loading'" class="space-y-3" aria-busy="true" aria-label="Loading the Team">
    <USkeleton class="h-8 w-48" />
    <USkeleton class="h-40" />
  </div>
  <UAlert
    v-else-if="view.state === 'failed'"
    color="error"
    variant="soft"
    icon="i-lucide-circle-alert"
    title="The Team could not be read"
    :description="view.message"
  />
  <UEmpty
    v-else-if="view.value === undefined"
    icon="i-lucide-users"
    title="No Team has this key"
    :description="`${teamKey} is not a Team in this workspace.`"
    :actions="[{ label: 'Teams', color: 'neutral', variant: 'outline', to: '/work/teams' }]"
  />
  <slot v-else :team="view.value" />
</template>
