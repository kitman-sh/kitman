<script setup lang="ts">
import RepositoryDeployTargets from '~/components/releases/RepositoryDeployTargets.vue'

definePageMeta({ layout: 'dashboard' })

const route = useRoute()

const workspaceId = useSelectedWorkspaceId()

const repoBindingId = computed(() => String(route.params.repository))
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
          description="Deploy Targets belong to a workspace's repositories."
        />
        <ClientOnly v-else>
          <RepositoryDeployTargets :key="repoBindingId" :workspace-id="workspaceId" :repo-binding-id="repoBindingId" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
