<script setup lang="ts">
import type { ProgramAgentList } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { programCatalogPath } from '~/utils/program-catalog'
import { linkKeepingRouteTeam } from '~/utils/route-team'

const props = defineProps<{ workspaceId: string; teamId: string }>()

const apiBaseUrl = useKitmanApiBaseUrl()

const catalog = useQuery<ProgramAgentList>({
  queryKey: computed(() => ['kitman', 'program-agents', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramAgentList>(
      'listProgramAgents',
      `${apiBaseUrl}/v1${programCatalogPath('program-agents', props.workspaceId, props.teamId || undefined)}`,
      { credentials: 'include', signal }
    )
})

const items = computed(() => catalog.data.value?.items ?? [])
</script>

<template>
  <UAlert v-if="catalog.isError.value" color="error" variant="soft" icon="i-lucide-shield-alert" title="Agent catalog failed to load" :description="catalog.error.value?.message" />
  <div v-if="catalog.isPending.value" class="space-y-3" aria-label="Loading catalog" aria-busy="true"><USkeleton v-for="skeleton in 4" :key="skeleton" class="h-28" /></div>
  <div v-else-if="!catalog.isError.value && items.length === 0" class="kitman-empty-ledger" role="status"><div><UIcon name="i-lucide-bot" /><strong>No Agents yet</strong><p>No Kit deployed here declares an Agent.</p></div></div>
  <div v-else id="agent-catalog-results" class="kitman-resource-ledger">
    <article v-for="item in items" :key="item.id" class="kitman-resource-row">
      <span class="kitman-resource-mark" aria-hidden="true">A</span>
      <div class="kitman-resource-copy">
        <p class="kitman-resource-kicker">{{ item.layer }} · kit {{ item.kit }}</p>
        <h2 class="kitman-resource-title">{{ item.id }}</h2>
        <div class="kitman-resource-facts"><span v-if="item.extends" class="kitman-resource-fact">Extends <strong>{{ item.extends }}</strong></span><span class="kitman-resource-fact">Harness <strong>{{ item.harness ?? 'Default' }}</strong></span><span class="kitman-resource-fact">Model <strong>{{ item.model ?? 'Default' }}</strong></span></div>
      </div>
      <div class="kitman-resource-actions"><UButton icon="i-lucide-arrow-up-right" label="Open Agent" color="primary" variant="soft" :to="linkKeepingRouteTeam(`/loops/agents/${encodeURIComponent(item.id)}`, $route.query)" /></div>
    </article>
  </div>
</template>
