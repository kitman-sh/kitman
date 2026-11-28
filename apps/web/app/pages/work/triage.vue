<script setup lang="ts">
import TriageQueue from '~/components/triage/TriageQueue.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Triage' })

const workspaceId = useSelectedWorkspaceId()
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page kitman-inbox-page">
        <header class="kitman-page-heading">
          <div>
            <h1>Triage</h1>
            <p class="text-sm text-muted">Work waiting in your Teams, oldest first.</p>
          </div>
        </header>
        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Triage gathers new work for your Teams in a workspace."
        />
        <ClientOnly v-else>
          <TriageQueue :workspace-id="workspaceId" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
