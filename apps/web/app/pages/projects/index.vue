<script setup lang="ts">
import ProjectCreateModal from '~/components/projects/ProjectCreateModal.vue'
import ProjectDirectory from '~/components/projects/ProjectDirectory.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Projects' })

const workspaceId = useSelectedWorkspaceId()

const createOpen = ref(false)
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>Projects</h1></div>
          <UButton icon="i-lucide-plus" label="New project" :disabled="!workspaceId" :title="workspaceId ? undefined : 'Choose a Workspace first'" @click="createOpen = true" />
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Projects belong to a workspace."
        />
        <ClientOnly v-else>
          <ProjectDirectory :workspace-id="workspaceId" @create="createOpen = true" />
          <ProjectCreateModal v-model:open="createOpen" :workspace-id="workspaceId" />
          <template #fallback>
            <div class="space-y-2" aria-busy="true" aria-label="Loading Projects">
              <USkeleton v-for="index in 3" :key="index" class="h-16" />
            </div>
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
