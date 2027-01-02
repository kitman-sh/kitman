<script setup lang="ts">
import AgentCatalog from '~/components/loops/AgentCatalog.vue'
import AgentRuleCatalog from '~/components/loops/AgentRuleCatalog.vue'
import BudgetCatalog from '~/components/loops/BudgetCatalog.vue'
import ClassifierCatalog from '~/components/loops/ClassifierCatalog.vue'
import ExperimentCatalog from '~/components/loops/ExperimentCatalog.vue'
import ModelPriceCatalog from '~/components/loops/ModelPriceCatalog.vue'
import ModelProfileCatalog from '~/components/loops/ModelProfileCatalog.vue'
import TeamScopeSelect from '~/components/shell/TeamScopeSelect.vue'
import { agentListTab } from '~/utils/agent-catalog'
import { routeTeamKey, routeTeamQuery } from '~/utils/route-team'
import { agentListTabs, type AgentListTab } from '~~/shared/types/route-contract'

const route = useRoute()

const router = useRouter()

const workspaceId = useSelectedWorkspaceId()

const routeTeam = useRouteTeam(workspaceId)

const tab = computed({
  get: () => agentListTab(route.query),
  set: (value: AgentListTab) =>
    router.replace({
      query: routeTeamQuery({ tab: value === 'agents' ? undefined : value }, routeTeamKey(route.query))
    })
})

const tabItems = computed(() => agentListTabs.map(item => ({ label: item.label, value: item.value, slot: item.value })))

useSeoMeta({ title: 'Agents' })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>Agents</h1></div>
          <div class="kitman-page-actions">
            <TeamScopeSelect :teams="routeTeam.teams.value" :team-key="routeTeam.team.value?.key" :pending="routeTeam.pending.value" workspace-label="Workspace layer" @choose="routeTeam.choose" />
          </div>
        </header>
        <ShellSectionTabs />
        <CommonPageTabs v-if="tabItems.length > 1" v-model="tab" label="Agents views" :items="tabItems" />
        <div v-if="routeTeam.pending.value" class="space-y-2" aria-busy="true"><USkeleton v-for="index in 3" :key="index" class="h-16" /></div>
        <AgentCatalog v-else-if="tab === 'agents'" :workspace-id="workspaceId" :team-id="routeTeam.teamId.value" />
        <ModelProfileCatalog v-else-if="tab === 'profiles'" :workspace-id="workspaceId" :team-id="routeTeam.teamId.value" :team-name="routeTeam.team.value?.name" />
        <ClassifierCatalog v-else-if="tab === 'classifiers'" :workspace-id="workspaceId" :team-id="routeTeam.teamId.value" :team-name="routeTeam.team.value?.name" />
        <AgentRuleCatalog v-else-if="tab === 'rules'" :workspace-id="workspaceId" :team-id="routeTeam.teamId.value" :team-name="routeTeam.team.value?.name" />
        <ExperimentCatalog v-else-if="tab === 'experiments'" :workspace-id="workspaceId" :team-id="routeTeam.teamId.value" :team-name="routeTeam.team.value?.name" />
        <ModelPriceCatalog v-else-if="tab === 'prices'" :workspace-id="workspaceId" :team-id="routeTeam.teamId.value" :team-name="routeTeam.team.value?.name" />
        <BudgetCatalog v-else-if="tab === 'budgets'" :workspace-id="workspaceId" :team-id="routeTeam.teamId.value" :team-name="routeTeam.team.value?.name" />
      </main>
    </template>
  </UDashboardPanel>
</template>
