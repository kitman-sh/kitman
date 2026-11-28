<script setup lang="ts">
import SavedViewDirectory from '~/components/tasks/SavedViewDirectory.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Views' })

const workspaceId = useSelectedWorkspaceId()
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>Views</h1></div>
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Saved Views belong to a workspace."
        />
        <ClientOnly v-else>
          <SavedViewDirectory :workspace-id="workspaceId" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
