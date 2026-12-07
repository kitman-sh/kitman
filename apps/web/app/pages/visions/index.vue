<script setup lang="ts">
import VisionCreateModal from '~/components/visions/VisionCreateModal.vue'
import VisionDirectory from '~/components/visions/VisionDirectory.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Visions' })

const workspaceId = useSelectedWorkspaceId()

const createOpen = ref(false)
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>Visions</h1></div>
          <UButton icon="i-lucide-plus" label="New vision" :disabled="!workspaceId" :title="workspaceId ? undefined : 'Choose a Workspace first'" @click="createOpen = true" />
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Visions belong to a workspace."
        />
        <ClientOnly v-else>
          <VisionDirectory :workspace-id="workspaceId" @create="createOpen = true" />
          <VisionCreateModal v-model:open="createOpen" :workspace-id="workspaceId" />
          <template #fallback>
            <div class="space-y-3" aria-busy="true" aria-label="Loading Visions">
              <USkeleton v-for="index in 2" :key="index" class="h-40" />
            </div>
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
