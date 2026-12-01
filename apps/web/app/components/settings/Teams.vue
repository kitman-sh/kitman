<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readView } from '~/utils/kitman-atoms'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{ workspaceId: string }>()

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const view = computed(() => readView(teams.value))

const sections = [
  { label: 'General', value: 'general' },
  { label: 'Members', value: 'members' },
  { label: 'Workflow', value: 'workflow' },
  { label: 'Triage', value: 'triage' }
] as const

const settingsLink = (key: string, section: (typeof sections)[number]['value']) =>
  `/work/teams/${encodeURIComponent(key)}/settings?section=${section}`
</script>

<template>
  <div class="space-y-3">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="text-sm text-muted">Join, leave and create Teams on the Teams page.</p>
      <UButton label="Open Teams" icon="i-lucide-arrow-right" color="neutral" variant="outline" to="/work/teams" />
    </div>
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Teams">
      <USkeleton v-for="index in 3" :key="index" class="h-12" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Teams could not be read"
      :description="view.message"
    />
    <p v-else-if="view.value.items.length === 0" class="py-4 text-sm text-muted">No Teams yet.</p>
    <ol v-else class="kitman-resource-ledger" aria-label="Team settings">
      <li v-for="team in view.value.items" :key="team.id" class="kitman-resource-row">
        <div class="kitman-resource-copy">
          <p class="kitman-resource-kicker">{{ team.key }}</p>
          <h3 class="kitman-resource-title">{{ team.name }}</h3>
        </div>
        <div class="kitman-resource-actions">
          <UButton
            v-for="section in sections"
            :key="section.value"
            :label="section.label"
            :aria-label="`${team.name} ${section.label.toLowerCase()}`"
            color="neutral"
            variant="ghost"
            :to="settingsLink(team.key, section.value)"
          />
        </div>
      </li>
    </ol>
  </div>
</template>
