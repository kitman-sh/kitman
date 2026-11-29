<script setup lang="ts">
import ReviewQueue from '~/components/review/ReviewQueue.vue'
import TaskShortcuts from '~/components/tasks/TaskShortcuts.vue'
import { reviewQueueShortcuts } from '~/utils/review-queue'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Review queue' })

const workspaceId = useSelectedWorkspaceId()

const userId = useSignedInPersonId(workspaceId)

const shortcutsOpen = ref(false)
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page kitman-inbox-page">
        <header class="kitman-page-heading">
          <h1>Review queue</h1>
          <CommonShortcutTip text="Keyboard shortcuts" :keys="['?']">
            <UButton
              icon="i-lucide-keyboard"
              color="neutral"
              variant="ghost"
              aria-label="Keyboard shortcuts"
              @click="shortcutsOpen = true"
            />
          </CommonShortcutTip>
        </header>

        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="The review queue gathers what waits on you in a workspace."
        />
        <ClientOnly v-else>
          <ReviewQueue v-if="userId" :workspace-id="workspaceId" :user-id="userId" @help="shortcutsOpen = true" />
          <USkeleton v-else class="h-40" />
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
        <TaskShortcuts v-model:open="shortcutsOpen" :shortcuts="reviewQueueShortcuts" />
      </main>
    </template>
  </UDashboardPanel>
</template>
