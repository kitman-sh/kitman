<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readView } from '~/utils/kitman-atoms'
import { teamAtom } from '~/utils/team-atoms'
import TeamGeneralSettings from './TeamGeneralSettings.vue'
import TeamMembers from './TeamMembers.vue'
import TeamTriageSettings from './TeamTriageSettings.vue'
import TeamWorkflow from './TeamWorkflow.vue'

const props = defineProps<{ workspaceId: string; teamId: string }>()

const team = useAtomValue(() => teamAtom(props.workspaceId)(props.teamId))

const view = computed(() => readView(team.value))

const tabs = [
  { label: 'General', value: 'general' },
  { label: 'Members', value: 'members' },
  { label: 'Workflow', value: 'workflow' },
  { label: 'Triage', value: 'triage' }
]

const route = useRoute()

const router = useRouter()

const tab = computed({
  get: () => tabs.find(item => item.value === route.query.section)?.value ?? 'general',
  set: section => router.replace({ query: { ...route.query, section } })
})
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
  <div v-else class="space-y-5">
    <header class="kitman-page-heading">
      <div><h1>{{ view.value.name }}</h1></div>
    </header>
    <CommonPageTabs v-model="tab" :label="`${view.value.name} settings`" :items="tabs" />
    <div class="max-w-3xl">
      <TeamGeneralSettings
        v-if="tab === 'general'"
        :workspace-id="workspaceId"
        :team="view.value"
      />
      <TeamMembers v-else-if="tab === 'members'" :workspace-id="workspaceId" :team="view.value" />
      <TeamTriageSettings v-else-if="tab === 'triage'" :workspace-id="workspaceId" :team="view.value" />
      <TeamWorkflow v-else :workspace-id="workspaceId" :team="view.value" />
    </div>
  </div>
</template>
