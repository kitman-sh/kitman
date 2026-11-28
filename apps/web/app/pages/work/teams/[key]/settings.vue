<script setup lang="ts">
import TeamKeyView from '~/components/teams/TeamKeyView.vue'
import TeamSettings from '~/components/teams/TeamSettings.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Team settings' })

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
          <TeamKeyView :workspace-id="workspaceId" :team-key="key" path="/settings">
            <template #default="{ team }">
              <TeamSettings :key="team.id" :workspace-id="workspaceId" :team-id="team.id" />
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
