<script setup lang="ts">
import VisionPage from '~/components/visions/VisionPage.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Vision' })

const route = useRoute()

const workspaceId = useSelectedWorkspaceId()

const visionId = computed(() => String(route.params.id))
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
          description="Visions belong to a workspace."
        />
        <ClientOnly v-else>
          <VisionPage :key="visionId" :workspace-id="workspaceId" :vision-id="visionId" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
