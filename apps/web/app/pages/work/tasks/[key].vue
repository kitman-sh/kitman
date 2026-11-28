<script setup lang="ts">
import TaskPage from '~/components/tasks/TaskPage.vue'

definePageMeta({ layout: 'dashboard' })

const route = useRoute()

const workspaceId = useSelectedWorkspaceId()

const key = computed(() => String(route.params.key))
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
          description="Tasks belong to a workspace."
        />
        <ClientOnly v-else>
          <TaskPage :workspace-id="workspaceId" :route-key="key" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
