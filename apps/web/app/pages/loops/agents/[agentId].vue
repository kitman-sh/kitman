<script setup lang="ts">
import type { ProgramAgentList } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { programCatalogPath } from '~/utils/program-catalog'

const route = useRoute()

const apiBaseUrl = useKitmanApiBaseUrl()

const workspaceId = useSelectedWorkspaceId()

const { teamId, pending: teamPending } = useRouteTeam(workspaceId)

const agentId = computed(() => String(route.params.agentId ?? ''))

const agents = useQuery<ProgramAgentList>({
  queryKey: computed(() => ['kitman', 'program-agents', workspaceId.value, teamId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(workspaceId.value) && !teamPending.value),
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramAgentList>(
      'listProgramAgents',
      `${apiBaseUrl}/v1${programCatalogPath('program-agents', workspaceId.value, teamId.value || undefined)}`,
      { credentials: 'include', signal }
    )
})

const agent = computed(() => agents.data.value?.items.find(item => item.id === agentId.value))

const network = computed(() => {
  const value = agent.value?.network

  if (value === undefined) return 'Default'

  return value === 'open' ? 'Open' : value.hosts.join(', ')
})

useSeoMeta({ title: () => `Agent ${agentId.value}` })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div>
            <h1>{{ agentId }}</h1>
            <p v-if="agent" class="text-sm text-muted">Resolves from the {{ agent.layer }} layer, kit {{ agent.kit }}</p>
          </div>
        </header>
        <ShellSectionTabs />
        <div v-if="agents.isPending.value" class="space-y-2" aria-busy="true"><USkeleton v-for="index in 3" :key="index" class="h-16" /></div>
        <UAlert v-else-if="agents.isError.value" color="error" variant="soft" title="The Agent is unavailable" :description="agents.error.value?.message" />
        <p v-else-if="!agent" class="text-sm text-muted">No Kit deployed here declares {{ agentId }}.</p>
        <template v-else>
          <section class="kitman-record-section">
            <dl class="kitman-settings-rows">
              <div v-if="agent.extends"><dt>Extends</dt><dd>{{ agent.extends }}</dd></div>
              <div><dt>Harness</dt><dd>{{ agent.harness ?? 'Default' }}</dd></div>
              <div><dt>Model</dt><dd>{{ agent.model ?? 'Default' }}</dd></div>
              <div><dt>Network</dt><dd>{{ network }}</dd></div>
              <div v-if="agent.sandbox"><dt>Sandbox</dt><dd>{{ agent.sandbox }}</dd></div>
            </dl>
          </section>
          <section v-if="agent.instructions" class="kitman-record-section">
            <h2 class="text-base font-semibold text-highlighted">Instructions</h2>
            <MarkdownText :text="agent.instructions" class="mt-4 text-sm text-muted" />
          </section>
          <p class="text-sm text-muted">Change this Agent in its Kit's <code>kitman.config.ts</code> and deploy it with <code>kitman deploy</code>.</p>
        </template>
      </main>
    </template>
  </UDashboardPanel>
</template>
