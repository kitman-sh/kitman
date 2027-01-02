<script setup lang="ts">
import type { ProgramAgentList } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { programCatalogPath } from '~/utils/program-catalog'
import { agentMarks, formatAgentFallbacks, sharedAgentSource } from '~/utils/agent-catalog'
import { agentPath } from '~~/shared/types/route-contract'
import { linkKeepingRouteTeam } from '~/utils/route-team'

const props = defineProps<{ workspaceId: string; teamId: string }>()

const route = useRoute()

const apiBaseUrl = useKitmanApiBaseUrl()

const catalog = useQuery<ProgramAgentList>({
  queryKey: computed(() => ['kitman', 'program-agents', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramAgentList>(
      'listProgramAgents',
      `${apiBaseUrl}/v1${programCatalogPath('program-agents', props.workspaceId, props.teamId || undefined)}`,
      { credentials: 'include', signal }
    )
})

const items = computed(() => catalog.data.value?.items ?? [])

const sharedSource = computed(() => sharedAgentSource(items.value))

const marks = computed(() => agentMarks(items.value.map(item => item.id)))
</script>

<template>
  <UAlert
    v-if="catalog.isError.value"
    color="error"
    variant="soft"
    icon="i-lucide-shield-alert"
    title="Agent catalog failed to load"
    :description="catalog.error.value?.message"
    :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => catalog.refetch() }]"
  />
  <div v-if="catalog.isPending.value" class="space-y-3" aria-label="Loading catalog" aria-busy="true"><USkeleton v-for="skeleton in 4" :key="skeleton" class="h-28" /></div>
  <div v-else-if="!catalog.isError.value && items.length === 0" class="kitman-empty-ledger" role="status"><div><UIcon name="i-lucide-bot" /><strong>No Agents yet</strong><p>No Kit deployed here declares an Agent.</p></div></div>
  <p v-else-if="sharedSource" class="text-sm text-muted">From the {{ sharedSource.layer }} layer, kit {{ sharedSource.kit }}</p>
  <div v-if="!catalog.isPending.value && !catalog.isError.value && items.length > 0" id="agent-catalog-results" class="kitman-resource-ledger">
    <article v-for="item in items" :key="item.id" class="kitman-resource-row">
      <span class="kitman-resource-mark" aria-hidden="true">{{ marks.get(item.id) }}</span>
      <div class="kitman-resource-copy">
        <p v-if="!sharedSource" class="kitman-resource-kicker">{{ item.layer }} · kit {{ item.kit }}</p>
        <h2 class="kitman-resource-title">{{ item.id }}</h2>
        <div class="kitman-resource-facts">
          <span v-if="item.extends" class="kitman-resource-fact">Extends <strong>{{ item.extends }}</strong></span>
          <span class="kitman-resource-fact">
            Harness <strong>{{ item.harness ?? 'Default' }}</strong>
            <UBadge v-if="item.fieldLayers?.harness" color="neutral" variant="subtle" size="xs" class="ml-1.5">{{ item.fieldLayers.harness }}</UBadge>
          </span>
          <span class="kitman-resource-fact">
            Model <strong>{{ item.model ?? 'Default' }}</strong>
            <UBadge v-if="item.fieldLayers?.model" color="neutral" variant="subtle" size="xs" class="ml-1.5">{{ item.fieldLayers.model }}</UBadge>
          </span>
          <span class="kitman-resource-fact">
            Effort <strong>{{ item.effort ?? 'Default' }}</strong>
            <UBadge v-if="item.fieldLayers?.effort" color="neutral" variant="subtle" size="xs" class="ml-1.5">{{ item.fieldLayers.effort }}</UBadge>
          </span>
          <span class="kitman-resource-fact">
            Fallbacks <strong>{{ formatAgentFallbacks(item.fallbacks) }}</strong>
            <UBadge v-if="item.fieldLayers?.fallbacks" color="neutral" variant="subtle" size="xs" class="ml-1.5">{{ item.fieldLayers.fallbacks }}</UBadge>
          </span>
        </div>
      </div>
      <div class="kitman-resource-actions"><UButton icon="i-lucide-arrow-right" label="Open Agent" color="primary" variant="soft" :to="linkKeepingRouteTeam(agentPath(item.id), route.query)" /></div>
    </article>
  </div>
</template>
