<script setup lang="ts">
import type { ProgramAgentList, ProgramLoopList } from '@kitman/core'
import { loopsUsingAgent } from '~/utils/agent-catalog'
import { browserFetchJson } from '~/utils/browser-request'
import { programCatalogPath } from '~/utils/program-catalog'
import { linkKeepingRouteTeam } from '~/utils/route-team'
import { agentPath, agentsPath } from '~~/shared/types/route-contract'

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

const loops = useQuery<ProgramLoopList>({
  queryKey: computed(() => ['kitman', 'program-loops', workspaceId.value, teamId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(workspaceId.value) && !teamPending.value),
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramLoopList>(
      'listProgramLoops',
      `${apiBaseUrl}/v1${programCatalogPath('program-loops', workspaceId.value, teamId.value || undefined)}`,
      { credentials: 'include', signal }
    )
})

const usedBy = computed(() => loopsUsingAgent(loops.data.value?.items ?? [], agentId.value))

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
        <header class="kitman-page-head">
          <CommonBreadcrumbs :items="[{ label: 'Loops', to: linkKeepingRouteTeam('/loops', route.query) }, { label: 'Agents', to: linkKeepingRouteTeam(agentsPath, route.query) }, { label: agentId }]" />
          <div class="kitman-page-heading">
            <div>
              <h1>{{ agentId }}</h1>
              <p v-if="agent" class="text-sm text-muted">Resolves from the {{ agent.layer }} layer, kit {{ agent.kit }}</p>
            </div>
          </div>
        </header>
        <ShellSectionTabs />
        <div v-if="agents.isPending.value" class="space-y-2" aria-busy="true"><USkeleton v-for="index in 3" :key="index" class="h-16" /></div>
        <UAlert v-else-if="agents.isError.value" color="error" variant="soft" title="The Agent is unavailable" :description="agents.error.value?.message" />
        <p v-else-if="!agent" class="text-sm text-muted">No Kit deployed here declares {{ agentId }}.</p>
        <template v-else>
          <section class="kitman-record-section">
            <dl class="kitman-loop-facts">
              <template v-if="agent.extends"><dt>Extends</dt><dd><NuxtLink :to="linkKeepingRouteTeam(agentPath(agent.extends), route.query)">{{ agent.extends }}</NuxtLink></dd></template>
              <dt>Harness</dt><dd>{{ agent.harness ?? 'Default' }}</dd>
              <dt>Model</dt><dd>{{ agent.model ?? 'Default' }}</dd>
              <dt>Network</dt><dd>{{ network }}</dd>
              <template v-if="agent.sandbox"><dt>Sandbox</dt><dd>{{ agent.sandbox }}</dd></template>
              <template v-if="agent.webSearch"><dt>Web search</dt><dd>Blocked</dd></template>
            </dl>
          </section>
          <section class="kitman-record-section" aria-labelledby="agent-loops">
            <h2 id="agent-loops" class="text-base font-semibold text-highlighted">Used by</h2>
            <USkeleton v-if="loops.isPending.value" class="mt-4 h-5 w-64 max-w-full" />
            <UAlert v-else-if="loops.isError.value" class="mt-4" color="error" variant="soft" title="Loops are unavailable" :description="loops.error.value?.message" />
            <ul v-else-if="usedBy.length > 0" class="kitman-loop-offers kitman-loop-agents mt-4">
              <li v-for="use in usedBy" :key="use.loop.id">
                <NuxtLink :to="linkKeepingRouteTeam(`/loops/${encodeURIComponent(use.loop.id)}`, route.query)">{{ use.loop.title }}</NuxtLink>
                <span class="text-muted"> as {{ use.roles.join(', ') }}</span>
              </li>
            </ul>
            <p v-else class="mt-4 text-sm text-muted">No Loop deployed here uses {{ agentId }}.</p>
          </section>
          <section v-if="agent.instructions" class="kitman-record-section" aria-labelledby="agent-instructions">
            <h2 id="agent-instructions" class="text-base font-semibold text-highlighted">Instructions</h2>
            <MarkdownText :text="agent.instructions" class="mt-4 text-sm text-muted" />
          </section>
          <p class="text-sm text-muted">Change this Agent in its Kit's <code>kitman.config.ts</code> and deploy it with <code>kitman deploy</code>.</p>
        </template>
      </main>
    </template>
  </UDashboardPanel>
</template>
