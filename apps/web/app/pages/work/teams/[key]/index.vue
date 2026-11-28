<script setup lang="ts">
import TeamTaskView from '~/components/tasks/TeamTaskView.vue'
import TeamKeyView from '~/components/teams/TeamKeyView.vue'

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
          description="Teams belong to a workspace."
        />
        <ClientOnly v-else>
          <TeamKeyView :workspace-id="workspaceId" :team-key="key" path="">
            <template #default="{ team }">
              <TeamTaskView :key="team.id" :workspace-id="workspaceId" :team="team" />
            </template>
          </TeamKeyView>
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
