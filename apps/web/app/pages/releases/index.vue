<script setup lang="ts">
import ReleaseDirectory from '~/components/releases/ReleaseDirectory.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Releases' })

const workspaceId = useSelectedWorkspaceId()
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>Releases</h1></div>
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Releases belong to a workspace's repositories."
        />
        <ClientOnly v-else>
          <ReleaseDirectory :workspace-id="workspaceId" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
