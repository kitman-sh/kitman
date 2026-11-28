<script setup lang="ts">
import type { InboxItem } from '@kitman/core'
import { inboxHeadline, inboxSubjectOf, inboxTask, snoozePresets, whatChanged } from '~/utils/inbox-view'
import InboxMcpApproval from './InboxMcpApproval.vue'
import InboxMemory from './InboxMemory.vue'
import InboxProposal from './InboxProposal.vue'
import InboxRunAction from './InboxRunAction.vue'
import InboxStartAction from './InboxStartAction.vue'

// The Task, with its editor, loads when one is opened, not with the list.
const TaskPage = defineAsyncComponent(() => import('~/components/tasks/TaskPage.vue'))

const props = defineProps<{
  workspaceId: string
  userId: string
  item: InboxItem
  wide: boolean
  keepFocus: (event: Event) => void
}>()

const emit = defineEmits<{ close: []; done: []; snooze: [until: string]; answered: [questionId: string] }>()

const snoozeOpen = defineModel<boolean>('snoozeOpen', { required: true })

const subject = computed(() => inboxSubjectOf(props.item))

/** What the item's subject is when read where it lives. */
const fullPage = computed(() => {
  const value = subject.value

  if (value.kind === 'task') return `/work/tasks/${encodeURIComponent(value.ref)}`

  if (value.kind === 'run') return `/runs/${encodeURIComponent(value.runId)}`

  if (value.kind === 'memory') return '/knowledge'

  if (value.kind === 'proposal') return '/knowledge?tab=proposals'

  if (value.kind === 'project_update') return `/projects/${encodeURIComponent(value.projectId)}`

  if (value.kind === 'runner') return `/runners?runner=${encodeURIComponent(value.runnerId)}`

  return undefined
})

const runId = computed(() =>
  subject.value.kind === 'task' || subject.value.kind === 'run' ? subject.value.runId : undefined
)

const changeRequestUrl = computed(
  () => props.item.notifications.find(notification => notification.payload.changeRequestUrl)?.payload.changeRequestUrl
)

const snoozeItems = computed(() => [
  snoozePresets(new Date()).map(preset => ({
    label: preset.label,
    onSelect: () => emit('snooze', preset.until.toISOString())
  }))
])
</script>

<template>
  <div class="kitman-inbox-detail space-y-5">
    <div class="kitman-inbox-detail-bar">
      <UButton
        v-if="!wide"
        icon="i-lucide-arrow-left"
        label="Back to the Inbox"
        color="neutral"
        variant="ghost"
        size="sm"
        @click="emit('close')"
      />
      <div class="kitman-inbox-detail-actions">
        <UButton
          v-if="fullPage"
          :to="fullPage"
          icon="i-lucide-maximize-2"
          label="Open full page"
          color="neutral"
          variant="ghost"
          size="sm"
        />
        <UDropdownMenu v-model:open="snoozeOpen" :items="snoozeItems" :content="{ onCloseAutoFocus: keepFocus }">
          <UButton icon="i-lucide-alarm-clock" color="neutral" variant="ghost" size="sm" aria-label="Snooze (H)">
            <UKbd value="H" class="max-sm:hidden" />
          </UButton>
        </UDropdownMenu>
        <UButton icon="i-lucide-check" color="neutral" variant="ghost" size="sm" aria-label="Done (E)" @click="emit('done')">
          <UKbd value="E" class="max-sm:hidden" />
        </UButton>
        <UButton v-if="wide" icon="i-lucide-x" color="neutral" variant="ghost" size="sm" @click="emit('close')">
          <span class="sr-only">Close the item</span>
          <UKbd value="Esc" />
        </UButton>
      </div>
    </div>

    <section class="space-y-2" aria-labelledby="inbox-changed-heading">
      <h2 id="inbox-changed-heading" class="text-sm font-semibold text-highlighted">
        What changed · {{ inboxHeadline(item) }}
      </h2>
      <ol class="kitman-inbox-changes">
        <li v-for="notification in whatChanged(item)" :key="notification.id">
          <strong>{{ notification.title }}</strong>
          <span>{{ notification.body }}</span>
          <span class="kitman-inbox-meta">
            <template v-if="notification.actorName">{{ notification.actorName }} · </template>
            <CommonTimestamp :at="notification.createdAt" />
          </span>
        </li>
      </ol>
    </section>

    <InboxRunAction
      v-if="item.action !== undefined && item.action !== 'decide' && item.action !== 'start' && runId !== undefined"
      :key="`${runId}:${item.action}`"
      :workspace-id="workspaceId"
      :user-id="userId"
      :run-id="runId"
      :action="item.action"
      :change-request-url="changeRequestUrl"
      :on-task="subject.kind === 'task'"
      :task="inboxTask(item)"
      @answered="questionId => emit('answered', questionId)"
    />

    <InboxStartAction
      v-if="item.action === 'start' && subject.kind === 'task'"
      :workspace-id="workspaceId"
      :task-ref="subject.ref"
    />

    <TaskPage v-if="subject.kind === 'task'" :key="subject.ref" :workspace-id="workspaceId" :route-key="subject.ref" in-pane />
    <RunsProgramRunView v-else-if="subject.kind === 'run'" :key="subject.runId" :run-id="subject.runId" />
    <InboxMemory
      v-else-if="subject.kind === 'memory'"
      :key="subject.memoryId"
      :workspace-id="workspaceId"
      :memory-id="subject.memoryId"
    />
    <InboxMcpApproval
      v-else-if="subject.kind === 'mcp_approval'"
      :key="subject.executionId"
      :workspace-id="workspaceId"
      :user-id="userId"
      :execution-id="subject.executionId"
      :item="item"
    />
    <ProjectsProjectLatestUpdate
      v-else-if="subject.kind === 'project_update'"
      :key="subject.projectId"
      :workspace-id="workspaceId"
      :project-id="subject.projectId"
      :project-name="subject.projectName"
    />
    <InboxProposal
      v-else-if="subject.kind === 'proposal'"
      :key="subject.proposalId"
      :workspace-id="workspaceId"
      :user-id="userId"
      :proposal-id="subject.proposalId"
    />
  </div>
</template>
