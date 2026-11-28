<script setup lang="ts">
import MyTasks from '~/components/tasks/MyTasks.vue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'My work' })

const workspaceId = useSelectedWorkspaceId()

const session = useAuthSessionQuery(workspaceId)

const userId = computed(() => {
  const me = session.data.value

  return me?.actorType === 'human' ? me.userId : me?.actorType === 'delegated_agent' ? me.delegatedByUserId : undefined
})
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
          <MyTasks v-if="userId" :workspace-id="workspaceId" :user-id="userId" />
          <USkeleton v-else class="h-40" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
      </main>
    </template>
  </UDashboardPanel>
</template>
