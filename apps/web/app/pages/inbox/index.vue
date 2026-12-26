<script setup lang="ts">
import type { InboxFilter } from '@kitman/core'
import InboxItems from '~/components/inbox/InboxItems.vue'
import InboxMyTeams from '~/components/inbox/InboxMyTeams.vue'
import InboxNewRun from '~/components/inbox/InboxNewRun.vue'
import TaskShortcuts from '~/components/tasks/TaskShortcuts.vue'
import { inboxShortcuts } from '~/utils/inbox-view'

definePageMeta({ layout: 'dashboard' })

useSeoMeta({ title: 'Inbox' })

const workspaceId = useSelectedWorkspaceId()

const userId = useSignedInPersonId(workspaceId)

const route = useRoute()

const router = useRouter()

const views = [
  { label: 'For me', value: 'for-me' },
  { label: 'My Teams', value: 'my-teams' }
] as const

const filters = [
  { label: 'Inbox', value: 'inbox' },
  { label: 'Unread', value: 'unread' },
  { label: 'Snoozed', value: 'snoozed' },
  { label: 'Done', value: 'done' }
] as const

const view = computed<(typeof views)[number]['value']>({
  get: () => (route.query.view === 'my-teams' ? 'my-teams' : 'for-me'),
  set: value => router.replace({ query: { ...route.query, view: value === 'for-me' ? undefined : value } })
})

const filter = computed<InboxFilter>({
  get: () => filters.find(item => item.value === route.query.filter)?.value ?? 'inbox',
  set: value => router.replace({ query: { ...route.query, filter: value === 'inbox' ? undefined : value } })
})

const shortcutsOpen = ref(false)
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <CommonMainActionGroup>
      <main class="kitman-page kitman-control-page kitman-inbox-page">
        <header class="kitman-page-heading">
          <div>
            <h1>Inbox<ClientOnly><InboxHeadingDot v-if="workspaceId && userId" :workspace-id="workspaceId" :user-id="userId" /></ClientOnly></h1>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <UButton
              icon="i-lucide-keyboard"
              color="neutral"
              variant="ghost"
              aria-label="Keyboard shortcuts"
              @click="shortcutsOpen = true"
            />
            <InboxNewRun />
          </div>
        </header>

        <UAlert
          v-if="!workspaceId"
          color="warning"
          variant="soft"
          icon="i-lucide-folder-search"
          title="Select a workspace"
          description="Your Inbox gathers what needs you in a workspace."
        />
        <ClientOnly v-else>
          <div class="space-y-4">
            <div class="kitman-inbox-tabs space-y-3">
              <CommonPageTabs v-model="view" label="Inbox" :items="views" />
              <CommonFilterChips v-if="view === 'for-me'" v-model="filter" label="Show" :items="filters" />
              <p v-else class="kitman-my-teams-note">
                My Teams shows your Teams' work as it stands now, so it has no unread, snoozed or done items to filter.
              </p>
            </div>
            <CommonMainActionRank v-if="userId" :position="0">
              <InboxItems
                v-if="view === 'for-me'"
                :workspace-id="workspaceId"
                :user-id="userId"
                :filter="filter"
                @help="shortcutsOpen = true"
              />
              <InboxMyTeams v-else :workspace-id="workspaceId" :user-id="userId" />
            </CommonMainActionRank>
            <USkeleton v-else class="h-40" />
          </div>
          <template #fallback>
            <USkeleton class="h-40" />
          </template>
        </ClientOnly>
        <TaskShortcuts v-model:open="shortcutsOpen" :shortcuts="inboxShortcuts" />
      </main>
      </CommonMainActionGroup>
    </template>
  </UDashboardPanel>
</template>
