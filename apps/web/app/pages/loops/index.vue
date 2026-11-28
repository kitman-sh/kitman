<script setup lang="ts">
import type { ProgramLoopList } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { programCatalogPath } from '~/utils/program-catalog'
import { linkKeepingRouteTeam } from '~/utils/route-team'
import AgentCatalog from '~/components/loops/AgentCatalog.vue'
import TeamScopeSelect from '~/components/shell/TeamScopeSelect.vue'

const config = useRuntimeConfig()

const workspaceId = useSelectedWorkspaceId()

const routeTeam = useRouteTeam(workspaceId)

const teamId = routeTeam.teamId

const newWork = useNewWork()

const route = useRoute()

const agentsTab = computed(() => route.query.tab === 'agents')

const loopsQuery = useQuery<ProgramLoopList>({
  queryKey: computed(() => ['kitman', 'program-loops', workspaceId.value, teamId.value]),
  enabled: useHydratedQueryEnabled(() => !agentsTab.value && Boolean(workspaceId.value) && !routeTeam.pending.value),
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramLoopList>(
      'listProgramLoops',
      `${config.public.kitmanApiBaseUrl}/v1${programCatalogPath('program-loops', workspaceId.value, teamId.value || undefined)}`,
      { credentials: 'include', signal }
    )
})

const loops = computed(() => loopsQuery.data.value?.items ?? [])

useSeoMeta({ title: () => (agentsTab.value ? 'Agents' : 'Loops') })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>{{ agentsTab ? 'Agents' : 'Loops' }}</h1></div>
          <div class="kitman-page-actions">
            <TeamScopeSelect :teams="routeTeam.teams.value" :team-key="routeTeam.team.value?.key" :pending="routeTeam.pending.value" workspace-label="Workspace layer" @choose="routeTeam.choose" />
            <UButton icon="i-lucide-play" label="New run" @click="newWork = { what: 'run' }" />
          </div>
        </header>
        <ShellSectionTabs />
        <div v-if="routeTeam.pending.value || (!agentsTab && loopsQuery.isPending.value)" class="space-y-2" aria-busy="true"><USkeleton v-for="index in 3" :key="index" class="h-16" /></div>
        <AgentCatalog v-else-if="agentsTab" :workspace-id="workspaceId" :team-id="teamId" />
        <UAlert v-else-if="loopsQuery.isError.value" color="error" variant="soft" title="Loops are unavailable" :description="loopsQuery.error.value?.message" />
        <ol v-else class="kitman-resource-ledger">
          <li v-for="loop in loops" :key="loop.id" class="kitman-resource-row">
            <div class="kitman-resource-copy">
              <h2 class="kitman-resource-title"><NuxtLink :to="linkKeepingRouteTeam(`/loops/${encodeURIComponent(loop.id)}`, route.query)">{{ loop.title }}</NuxtLink></h2>
              <p class="kitman-resource-description">{{ loop.version ? `${loop.version} · ` : '' }}{{ loop.outcome ? `${loop.outcome} · ` : '' }}<span class="capitalize">{{ loop.layer }}</span> layer</p>
            </div>
            <div class="kitman-resource-actions"><UButton icon="i-lucide-play" label="Run" color="primary" variant="soft" @click="newWork = { what: 'run', loop: loop.id }" /></div>
          </li>
          <li v-if="loops.length === 0" class="py-4 text-sm text-muted">No Kit deployed here declares a Loop yet.</li>
        </ol>
      </main>
    </template>
  </UDashboardPanel>
</template>
