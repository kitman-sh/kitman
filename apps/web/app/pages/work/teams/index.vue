<script setup lang="ts">
import TeamCreateModal from '~/components/teams/TeamCreateModal.vue'
import TeamDirectory from '~/components/teams/TeamDirectory.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Teams' })

const workspaceId = useSelectedWorkspaceId()

const createOpen = ref(false)
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>Teams</h1></div>
          <UButton icon="i-lucide-plus" label="Create Team" :disabled="!workspaceId" :title="workspaceId ? undefined : 'Choose a Workspace first'" @click="createOpen = true" />
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Teams belong to a workspace."
        />
        <ClientOnly v-else>
          <TeamDirectory :workspace-id="workspaceId" />
          <TeamCreateModal v-model:open="createOpen" :workspace-id="workspaceId" />
          <template #fallback>
            <div class="space-y-2" aria-busy="true" aria-label="Loading Teams">
              <USkeleton v-for="index in 3" :key="index" class="h-16" />
            </div>
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
