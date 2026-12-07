<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import MissionCreateModal from '~/components/missions/MissionCreateModal.vue'
import MissionDirectory from '~/components/missions/MissionDirectory.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: missionCopy.plural })

const workspaceId = useSelectedWorkspaceId()

const createOpen = ref(false)
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>{{ missionCopy.plural }}</h1></div>
          <UButton icon="i-lucide-plus" :label="`New ${missionCopy.nounLower}`" :disabled="!workspaceId" :title="workspaceId ? undefined : 'Choose a Workspace first'" @click="createOpen = true" />
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          :description="`${missionCopy.plural} belong to a workspace.`"
        />
        <ClientOnly v-else>
          <MissionDirectory :workspace-id="workspaceId" @create="createOpen = true" />
          <MissionCreateModal v-model:open="createOpen" :workspace-id="workspaceId" />
          <template #fallback>
            <div class="space-y-2" aria-busy="true" :aria-label="`Loading ${missionCopy.plural}`">
              <USkeleton v-for="index in 3" :key="index" class="h-16" />
            </div>
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
