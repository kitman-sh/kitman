<script setup lang="ts">
import type { ProgramLoopList, ResolvedProgramAgent } from '@kitman/core'
import AgentReportPanel from '~/components/loops/AgentReportPanel.vue'
import AgentResolvePanel from '~/components/loops/AgentResolvePanel.vue'
import { agentDetailTab, formatAgentFallbacks, loopsUsingAgent } from '~/utils/agent-catalog'
import { formatFieldSource } from '~/utils/agent-rules'
import { browserFetchJson, BrowserRequestError, kitmanRequest } from '~/utils/browser-request'
import { programCatalogPath } from '~/utils/program-catalog'
import { linkKeepingRouteTeam, routeTeamKey, routeTeamQuery } from '~/utils/route-team'
import { agentDetailTabs, agentPath, agentsPath, type AgentDetailTab } from '~~/shared/types/route-contract'

const route = useRoute()

const router = useRouter()

const apiBaseUrl = useKitmanApiBaseUrl()

const workspaceId = useSelectedWorkspaceId()

const { teamId, pending: teamPending } = useRouteTeam(workspaceId)

const agentId = computed(() => String(route.params.agentId ?? ''))

const tab = computed({
  get: () => agentDetailTab(route.query),
  set: (value: AgentDetailTab) =>
    router.replace({
      query: routeTeamQuery({ tab: value === 'overview' ? undefined : value }, routeTeamKey(route.query))
    })
})

const tabItems = computed(() =>
  agentDetailTabs.map(item => ({ label: item.label, value: item.value, slot: item.value }))
)

const resolved = useQuery<ResolvedProgramAgent | null>({
  queryKey: computed(() => ['kitman', 'agent-resolved', workspaceId.value, teamId.value, agentId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(workspaceId.value) && Boolean(agentId.value) && !teamPending.value),
  retry: false,
  queryFn: async ({ signal }) => {
    try {
      return await kitmanRequest(
        'resolvedAgent',
        createKitmanClient(apiBaseUrl).resolvedAgent(workspaceId.value, {
          agent: agentId.value,
          ...(teamId.value ? { teamId: teamId.value } : undefined)
        }),
        signal
      )
    } catch (error) {
      if (error instanceof BrowserRequestError && error.kind === 'not_found') return null

      throw error
    }
  }
})

const agent = computed(() => resolved.data.value ?? undefined)

const harnessSource = computed(() => formatFieldSource(agent.value?.sources.harness))

const modelSource = computed(() => formatFieldSource(agent.value?.sources.model))

const effortSource = computed(() => formatFieldSource(agent.value?.sources.effort))

const fallbacksSource = computed(() => formatFieldSource(agent.value?.sources.fallbacks))

const skillsSource = computed(() => formatFieldSource(agent.value?.sources.skills))

const networkSource = computed(() => formatFieldSource(agent.value?.sources.network))

const sandboxSource = computed(() => formatFieldSource(agent.value?.sources.sandbox))

const webSearchSource = computed(() => formatFieldSource(agent.value?.sources.webSearch))

const instructionsSource = computed(() => formatFieldSource(agent.value?.sources.instructions))

const rulesTabLink = computed(() => linkKeepingRouteTeam(`${agentsPath}?tab=rules`, route.query))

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
        <CommonPageTabs v-model="tab" :label="`${agentId} views`" :items="tabItems" content>
          <template #overview>
            <div v-if="tab === 'overview'">
              <div v-if="resolved.isPending.value" class="space-y-2" aria-busy="true"><USkeleton v-for="index in 3" :key="index" class="h-16" /></div>
              <UAlert
                v-else-if="resolved.isError.value"
                color="error"
                variant="soft"
                title="The Agent is unavailable"
                :description="resolved.error.value?.message"
                :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => resolved.refetch() }]"
              />
              <p v-else-if="!agent" class="text-sm text-muted">No Kit deployed here declares {{ agentId }}.</p>
              <template v-else>
                <section class="kitman-record-section">
                  <dl class="kitman-loop-facts">
                    <template v-if="agent.extends"><dt>Extends</dt><dd><NuxtLink :to="linkKeepingRouteTeam(agentPath(agent.extends), route.query)">{{ agent.extends }}</NuxtLink></dd></template>
                    <dt>Harness</dt>
                    <dd>
                      {{ agent.harness ?? 'Default' }}
                      <UBadge v-if="harnessSource" :color="harnessSource.color" variant="subtle" size="xs" class="ml-1.5" :title="harnessSource.title">{{ harnessSource.label }}</UBadge>
                    </dd>
                    <dt>Model</dt>
                    <dd>
                      {{ agent.model ?? 'Default' }}
                      <UBadge v-if="modelSource" :color="modelSource.color" variant="subtle" size="xs" class="ml-1.5" :title="modelSource.title">{{ modelSource.label }}</UBadge>
                    </dd>
                    <dt>Effort</dt>
                    <dd>
                      {{ agent.effort ?? 'Default' }}
                      <UBadge v-if="effortSource" :color="effortSource.color" variant="subtle" size="xs" class="ml-1.5" :title="effortSource.title">{{ effortSource.label }}</UBadge>
                    </dd>
                    <dt>Fallbacks</dt>
                    <dd>
                      {{ formatAgentFallbacks(agent.fallbacks) }}
                      <UBadge v-if="fallbacksSource" :color="fallbacksSource.color" variant="subtle" size="xs" class="ml-1.5" :title="fallbacksSource.title">{{ fallbacksSource.label }}</UBadge>
                    </dd>
                    <template v-if="(agent.skills && agent.skills.length > 0) || skillsSource">
                      <dt>Skills</dt>
                      <dd>
                        {{ agent.skills && agent.skills.length > 0 ? agent.skills.join(', ') : 'None' }}
                        <UBadge v-if="skillsSource" :color="skillsSource.color" variant="subtle" size="xs" class="ml-1.5" :title="skillsSource.title">{{ skillsSource.label }}</UBadge>
                      </dd>
                    </template>
                    <template v-if="agent.rules && agent.rules.length > 0">
                      <dt>Applied rules</dt>
                      <dd>
                        <NuxtLink :to="rulesTabLink">
                          {{ agent.rules.map(rule => `${rule.ruleId}@r${rule.revision} (${rule.fields.join(', ')})`).join(', ') }}
                        </NuxtLink>
                      </dd>
                    </template>
                    <dt>Network</dt>
                    <dd>
                      {{ network }}
                      <UBadge v-if="networkSource" :color="networkSource.color" variant="subtle" size="xs" class="ml-1.5" :title="networkSource.title">{{ networkSource.label }}</UBadge>
                    </dd>
                    <template v-if="agent.sandbox">
                      <dt>Sandbox</dt>
                      <dd>
                        {{ agent.sandbox }}
                        <UBadge v-if="sandboxSource" :color="sandboxSource.color" variant="subtle" size="xs" class="ml-1.5" :title="sandboxSource.title">{{ sandboxSource.label }}</UBadge>
                      </dd>
                    </template>
                    <template v-if="agent.webSearch">
                      <dt>Web search</dt>
                      <dd>
                        Blocked
                        <UBadge v-if="webSearchSource" :color="webSearchSource.color" variant="subtle" size="xs" class="ml-1.5" :title="webSearchSource.title">{{ webSearchSource.label }}</UBadge>
                      </dd>
                    </template>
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
                  <div class="flex flex-wrap items-center gap-2">
                    <h2 id="agent-instructions" class="text-base font-semibold text-highlighted">Instructions</h2>
                    <UBadge v-if="instructionsSource" :color="instructionsSource.color" variant="subtle" size="xs" :title="instructionsSource.title">{{ instructionsSource.label }}</UBadge>
                  </div>
                  <MarkdownText :text="agent.instructions" class="mt-4 text-sm text-muted" />
                </section>
                <AgentResolvePanel
                  :workspace-id="workspaceId"
                  :team-id="teamId"
                  :agent-id="agentId"
                  :loops="loops.data.value?.items ?? []"
                />
                <p class="text-sm text-muted">Change this Agent in its Kit's <code>kitman.config.ts</code> and deploy it with <code>kitman deploy</code>, or patch it with an <NuxtLink :to="rulesTabLink">Agent Rule</NuxtLink>.</p>
              </template>
            </div>
          </template>
          <template #report>
            <div v-if="tab === 'report'">
              <div v-if="teamPending" class="space-y-2" aria-busy="true"><USkeleton v-for="index in 3" :key="index" class="h-12" /></div>
              <AgentReportPanel v-else :workspace-id="workspaceId" :team-id="teamId" :agent-id="agentId" />
            </div>
          </template>
        </CommonPageTabs>
      </main>
    </template>
  </UDashboardPanel>
</template>
