<script setup lang="ts">
import SavedViewTasks from '~/components/tasks/SavedViewTasks.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Saved view' })

const route = useRoute()

const workspaceId = useSelectedWorkspaceId()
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
          description="Saved Views belong to a workspace."
        />
        <ClientOnly v-else>
          <SavedViewTasks :workspace-id="workspaceId" :view-id="String(route.params.id)" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
