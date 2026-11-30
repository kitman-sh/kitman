<script setup lang="ts">
import AgentCatalog from '~/components/loops/AgentCatalog.vue'
import TeamScopeSelect from '~/components/shell/TeamScopeSelect.vue'

const workspaceId = useSelectedWorkspaceId()

const routeTeam = useRouteTeam(workspaceId)

const newWork = useNewWork()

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
            <UButton icon="i-lucide-play" label="New run" @click="newWork = { what: 'run' }" />
          </div>
        </header>
        <ShellSectionTabs />
        <div v-if="routeTeam.pending.value" class="space-y-2" aria-busy="true"><USkeleton v-for="index in 3" :key="index" class="h-16" /></div>
        <AgentCatalog v-else :workspace-id="workspaceId" :team-id="routeTeam.teamId.value" />
      </main>
    </template>
  </UDashboardPanel>
</template>
