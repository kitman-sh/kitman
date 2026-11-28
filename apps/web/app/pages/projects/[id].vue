<script setup lang="ts">
import ProjectPage from '~/components/projects/ProjectPage.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Project' })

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
          description="Projects belong to a workspace."
        />
        <ClientOnly v-else>
          <ProjectPage :key="projectId" :workspace-id="workspaceId" :project-id="projectId" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
