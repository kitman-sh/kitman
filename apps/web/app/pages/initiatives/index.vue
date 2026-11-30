<script setup lang="ts">
import InitiativeCreateModal from '~/components/initiatives/InitiativeCreateModal.vue'
import InitiativeDirectory from '~/components/initiatives/InitiativeDirectory.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Initiatives' })

const workspaceId = useSelectedWorkspaceId()

const createOpen = ref(false)
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>Initiatives</h1></div>
          <UButton icon="i-lucide-plus" label="New initiative" :disabled="!workspaceId" :title="workspaceId ? undefined : 'Choose a Workspace first'" @click="createOpen = true" />
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Initiatives belong to a workspace."
        />
        <ClientOnly v-else>
          <InitiativeDirectory :workspace-id="workspaceId" @create="createOpen = true" />
          <InitiativeCreateModal v-model:open="createOpen" :workspace-id="workspaceId" />
          <template #fallback>
            <div class="space-y-3" aria-busy="true" aria-label="Loading Initiatives">
              <USkeleton v-for="index in 2" :key="index" class="h-40" />
            </div>
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
