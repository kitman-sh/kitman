<script setup lang="ts">
const route = useRoute()

const workspaceId = useSelectedWorkspaceId()

const { teamId, pending: teamPending } = useRouteTeam(workspaceId)

const loopId = computed(() => String(route.params.loop))

useSeoMeta({ title: () => `Loop ${loopId.value}` })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main v-if="!workspaceId" class="kitman-page kitman-control-page">
        <h1>{{ loopId }}</h1>
        <ShellSectionTabs />
        <UAlert
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Loops resolve per workspace."
        />
      </main>
      <ClientOnly v-else>
        <main v-if="teamPending" class="kitman-page kitman-control-page" aria-busy="true" aria-label="Loading the Loop">
          <ShellSectionTabs />
          <USkeleton v-for="index in 3" :key="index" class="h-16" />
        </main>
        <LoopsLoopPage v-else :workspace-id="workspaceId" :team-id="teamId" :loop-id="loopId" />
        <template #fallback>
          <main class="kitman-page kitman-control-page" aria-busy="true" aria-label="Loading the Loop">
            <ShellSectionTabs />
            <USkeleton v-for="index in 3" :key="index" class="h-16" />
          </main>
        </template>
      </ClientOnly>
    </template>
  </UDashboardPanel>
</template>
