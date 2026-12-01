<script setup lang="ts">
import InitiativePage from '~/components/initiatives/InitiativePage.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Initiative' })

const route = useRoute()

const workspaceId = useSelectedWorkspaceId()

const initiativeId = computed(() => String(route.params.id))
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
          description="Initiatives belong to a workspace."
        />
        <ClientOnly v-else>
          <InitiativePage :key="initiativeId" :workspace-id="workspaceId" :initiative-id="initiativeId" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
