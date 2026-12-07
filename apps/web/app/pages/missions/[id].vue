<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import MissionPage from '~/components/missions/MissionPage.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: missionCopy.noun })

const route = useRoute()

const workspaceId = useSelectedWorkspaceId()

const projectId = computed(() => String(route.params.id))
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          :description="`${missionCopy.plural} belong to a workspace.`"
        />
        <ClientOnly v-else>
          <MissionPage :key="projectId" :workspace-id="workspaceId" :project-id="projectId" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
