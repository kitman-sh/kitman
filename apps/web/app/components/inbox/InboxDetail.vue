<script setup lang="ts">
import { missionPath } from '~~/shared/types/mission-copy'
import type { InboxItem } from '@kitman/core'
import { inboxHeadline, inboxSubjectOf, inboxTask, snoozeMenu, whatChanged } from '~/utils/inbox-view'
import InboxMcpApproval from './InboxMcpApproval.vue'
import InboxMemory from './InboxMemory.vue'
import InboxMissionDraft from './InboxMissionDraft.vue'
import InboxPmRatings from './InboxPmRatings.vue'
import InboxProposal from './InboxProposal.vue'
import InboxRunAction from './InboxRunAction.vue'
import InboxStartAction from './InboxStartAction.vue'

// The Task, with its editor, loads when one is opened, not with the list.
const TaskPage = defineAsyncComponent(() => import('~/components/tasks/TaskPage.vue'))

const props = defineProps<{
  workspaceId: string
  userId: string
  item: InboxItem
  /** Every item of the open row, `item` among them. */
  items: readonly InboxItem[]
  wide: boolean
  keepFocus: (event: Event) => void
}>()

const emit = defineEmits<{
  close: []
  done: []
  snooze: [until: string]
  pickSnooze: []
  answered: [questionId: string]
}>()

const snoozeOpen = defineModel<boolean>('snoozeOpen', { required: true })

const subject = computed(() => inboxSubjectOf(props.item))

/** What the item's subject is when read where it lives. */
const fullPage = computed(() => {
  const value = subject.value

  if (value.kind === 'task') return `/work/tasks/${encodeURIComponent(value.ref)}`

  if (value.kind === 'run') return `/runs/${encodeURIComponent(value.runId)}`

  if (value.kind === 'memory') return '/knowledge'

  if (value.kind === 'proposal') return '/knowledge?tab=proposals'

  if (value.kind === 'mission_update') return missionPath(value.projectId)

  if (value.kind === 'runner') return `/runners?runner=${encodeURIComponent(value.runnerId)}`

  if (value.kind === 'mission') return missionPath(value.projectId)

  if (value.kind === 'forge_connection') return '/settings/forges'

  if (value.kind === 'agent_rule') return '/loops/-/agents'

  if (value.kind === 'experiment') return `/loops/-/agents/experiments/${encodeURIComponent(value.experimentId)}`

  return undefined
})

/** What each of the row's items asks of a Run, so no item's action is out of reach. */
const runActions = computed(() =>
  props.items.flatMap(member => {
    const memberSubject = inboxSubjectOf(member)
    const runId = memberSubject.kind === 'task' || memberSubject.kind === 'run' ? memberSubject.runId : undefined

    if (member.action === undefined || member.action === 'decide' || member.action === 'start' || runId === undefined)
      return []

    const changeRequestUrl = member.notifications.find(notification => notification.payload.changeRequestUrl)?.payload
      .changeRequestUrl

    const loopTitle = member.notifications.find(notification => notification.payload.loopTitle)?.payload.loopTitle

    return [
      {
        runId,
        action: member.action,
        onTask: memberSubject.kind === 'task',
        task: inboxTask(member),
        ...(changeRequestUrl === undefined ? undefined : { changeRequestUrl }),
        ...(loopTitle === undefined ? undefined : { loopTitle })
      }
    ]
  })
)

/** The files each delivery conflict the group's items tell of is on, whole, as its body lists them. */
const conflicts = computed(() =>
  props.items.flatMap(member => member.notifications).flatMap(notification =>
    notification.kind === 'delivery_conflicted' && notification.payload.files !== undefined
      ? [{ id: notification.id, files: notification.payload.files, more: notification.payload.moreFiles }]
      : []
  )
)


/** The Runs of the row's Task, whose own page would show their PM interruptions; a Run's pane shows its own. */
const runsToRate = computed(() => [
  ...new Set(
    props.items.flatMap(member => {
      const memberSubject = inboxSubjectOf(member)

      return memberSubject.kind === 'task' && memberSubject.runId !== undefined ? [memberSubject.runId] : []
    })
  )
])

const taskToStart = computed(() => {
  const starting = props.items.find(member => member.action === 'start' && member.subject.kind === 'task')
  const startingSubject = starting === undefined ? undefined : inboxSubjectOf(starting)

  return startingSubject?.kind === 'task' ? startingSubject.ref : undefined
})

// The row's actions and its subject show one filled action between them: the first shown.
provideMainActionGroup()

const snoozeItems = computed(() =>
  snoozeMenu(
    new Date(),
    until => emit('snooze', until),
    () => emit('pickSnooze')
  )
)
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
          <CommonShortcutTip text="Snooze" :keys="['h']">
            <UButton icon="i-lucide-alarm-clock" color="neutral" variant="ghost" size="sm" aria-label="Snooze (H)" />
          </CommonShortcutTip>
        </UDropdownMenu>
        <CommonShortcutTip text="Done" :keys="['e']">
          <UButton icon="i-lucide-check" color="neutral" variant="ghost" size="sm" aria-label="Done (E)" @click="emit('done')" />
        </CommonShortcutTip>
        <CommonShortcutTip v-if="wide" text="Close the item" :keys="['escape']">
          <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="sm" aria-label="Close the item" @click="emit('close')" />
        </CommonShortcutTip>
      </div>
    </div>

    <section class="space-y-2" aria-labelledby="inbox-changed-heading">
      <h2 id="inbox-changed-heading" class="text-sm font-semibold text-highlighted">
        What changed · {{ inboxHeadline(item) }}
      </h2>
      <ol class="kitman-inbox-changes">
        <li v-for="notification in whatChanged(items)" :key="notification.id">
          <strong>{{ notification.title }}</strong>
          <span>{{ notification.body }}</span>
          <span class="kitman-inbox-meta">
            <template v-if="notification.actorName">{{ notification.actorName }} · </template>
            <CommonTimestamp :at="notification.createdAt" />
          </span>
        </li>
      </ol>
    </section>

    <section v-for="conflict in conflicts" :key="conflict.id" class="space-y-2" :aria-labelledby="`conflict-${conflict.id}`">
      <h2 :id="`conflict-${conflict.id}`" class="text-sm font-semibold text-highlighted">Conflicting files</h2>
      <ul v-if="conflict.files.length > 0" class="list-disc ps-5 text-sm">
        <li v-for="file in conflict.files" :key="file"><code>{{ file }}</code></li>
      </ul>
      <p v-else class="text-sm text-muted">Merging it in named no files.</p>
      <p v-if="conflict.more !== undefined" class="text-sm text-muted">And {{ conflict.more }} more, which the Run names.</p>
    </section>

    <CommonMainActionRank
      v-for="(shownAction, index) in runActions"
      :key="`${shownAction.runId}:${shownAction.action}`"
      :position="index"
    >
      <InboxRunAction
        :workspace-id="workspaceId"
        :user-id="userId"
        :run-id="shownAction.runId"
        :action="shownAction.action"
        :change-request-url="shownAction.changeRequestUrl"
        :on-task="shownAction.onTask"
        :task="shownAction.task"
        :loop-title="shownAction.loopTitle"
        @answered="questionId => emit('answered', questionId)"
      />
    </CommonMainActionRank>

    <CommonMainActionRank :position="runActions.length">
      <InboxStartAction v-if="taskToStart !== undefined" :workspace-id="workspaceId" :task-ref="taskToStart" />
    </CommonMainActionRank>

    <InboxPmRatings
      v-for="runId in runsToRate"
      :key="`ratings-${runId}`"
      :run-id="runId"
      :user-id="userId"
    />

    <CommonMainActionRank :position="runActions.length + 1">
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
      <InboxMissionDraft
        v-else-if="subject.kind === 'mission_update'"
        :key="item.subject.id"
        :workspace-id="workspaceId"
        :project-id="subject.projectId"
        :draft-id="item.subject.id"
      />
      <InboxProposal
        v-else-if="subject.kind === 'proposal'"
        :key="subject.proposalId"
        :workspace-id="workspaceId"
        :user-id="userId"
        :proposal-id="subject.proposalId"
      />
    </CommonMainActionRank>
  </div>
</template>
