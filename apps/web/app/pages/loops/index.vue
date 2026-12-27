<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { ProgramLoopList } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { readInTurn, readValue, readView } from '~/utils/kitman-atoms'
import { latestLoopRunsAtom } from '~/utils/loop-page'
import { programCatalogPath } from '~/utils/program-catalog'
import { linkKeepingRouteTeam } from '~/utils/route-team'
import { isRunListChange } from '~/utils/run-list'
import TeamScopeSelect from '~/components/shell/TeamScopeSelect.vue'
import { agentsPath } from '~~/shared/types/route-contract'

const config = useRuntimeConfig()

const workspaceId = useSelectedWorkspaceId()

const routeTeam = useRouteTeam(workspaceId)

const teamId = routeTeam.teamId

const newWork = useNewWork()

const route = useRoute()

if (route.query.tab === 'agents') await navigateTo({ path: agentsPath, query: { ...route.query, tab: undefined } }, { replace: true })

const loopsQuery = useQuery<ProgramLoopList>({
  queryKey: computed(() => ['kitman', 'program-loops', workspaceId.value, teamId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(workspaceId.value) && !routeTeam.pending.value),
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramLoopList>(
      'listProgramLoops',
      `${config.public.kitmanApiBaseUrl}/v1${programCatalogPath('program-loops', workspaceId.value, teamId.value || undefined)}`,
      { credentials: 'include', signal }
    )
})

const loops = computed(() => loopsQuery.data.value?.items ?? [])

const latestRunsAtom = () =>
  latestLoopRunsAtom(`${workspaceId.value}/${teamId.value}/${loops.value.map(loop => loop.id).join(',')}`)

const latestRunsRead = useAtomValue(latestRunsAtom)

const latestRuns = computed(() => readView(latestRunsRead.value))

const lastRunAt = computed(
  () => new Map((readValue(latestRuns.value)?.items ?? []).map(item => [item.loopId, item.startedAt ?? item.createdAt]))
)

const registry = injectRegistry()

useRunScopeLive({
  workspaceId,
  teamId: computed(() => undefined),
  changed: isRunListChange,
  refresh: () => void readInTurn(registry, latestRunsAtom())
})

useSeoMeta({ title: 'Loops' })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>Loops</h1></div>
          <div class="kitman-page-actions">
            <TeamScopeSelect :teams="routeTeam.teams.value" :team-key="routeTeam.team.value?.key" :pending="routeTeam.pending.value" workspace-label="Workspace layer" @choose="routeTeam.choose" />
            <UButton icon="i-lucide-play" label="New run" @click="newWork = { what: 'run' }" />
          </div>
        </header>
        <ShellSectionTabs />
        <div v-if="routeTeam.pending.value || loopsQuery.isPending.value" class="space-y-2" aria-busy="true"><USkeleton v-for="index in 3" :key="index" class="h-16" /></div>
        <UAlert v-else-if="loopsQuery.isError.value" color="error" variant="soft" title="Loops are unavailable" :description="loopsQuery.error.value?.message" />
        <ol v-else class="kitman-resource-ledger">
          <li v-for="loop in loops" :key="loop.id" class="kitman-resource-row">
            <div class="kitman-resource-copy">
              <h2 class="kitman-resource-title"><NuxtLink :to="linkKeepingRouteTeam(`/loops/${encodeURIComponent(loop.id)}`, route.query)">{{ loop.title }}</NuxtLink></h2>
              <p v-if="loop.description" class="kitman-resource-description">{{ loop.description }}</p>
              <div class="kitman-resource-facts">
                <span v-if="loop.version" class="kitman-resource-fact">Version <strong>{{ loop.version }}</strong></span>
                <span v-if="loop.outcome" class="kitman-resource-fact">Outcome <strong>{{ loop.outcome }}</strong></span>
                <span class="kitman-resource-fact">Layer <strong class="capitalize">{{ loop.layer }}</strong></span>
                <LoopsLoopLastRun :at="lastRunAt.get(loop.id)" :ready="latestRuns.state === 'ready'" />
              </div>
            </div>
            <div class="kitman-resource-actions"><UButton icon="i-lucide-play" label="Run" color="primary" variant="soft" @click="newWork = { what: 'run', loop: loop.id }" /></div>
          </li>
          <li v-if="loops.length === 0" class="py-4 text-sm text-muted">No Kit deployed here declares a Loop yet.</li>
        </ol>
      </main>
    </template>
  </UDashboardPanel>
</template>
