<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { FeedbackDraft, FeedbackStatus, SentFeedback } from '@kitman/core'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import {
  discardFeedbackDraftAtom,
  feedbackDraftsAtom,
  feedbackDraftsPageAtom,
  sentFeedbackAtom,
  sentFeedbackPageAtom
} from '~/utils/kitman-feedback'

const props = defineProps<{ readonly workspaceId: string }>()

const firstPage = useAtomValue(() => sentFeedbackAtom(props.workspaceId))

const draftsPage = useAtomValue(() => feedbackDraftsAtom(props.workspaceId))

const view = computed(() => readView(firstPage.value))

const later = shallowRef<{ readonly items: readonly SentFeedback[]; readonly nextCursor?: string }>()

const loadingMore = ref(false)

const moreFailure = ref<string>()

/** Bumped when the Workspace or its first page changes, so a page read before then is discarded. */
let listGeneration = 0

watch([() => props.workspaceId, () => readValue(view.value)], () => {
  listGeneration += 1
  later.value = undefined
  loadingMore.value = false
  moreFailure.value = undefined
})

const items = computed(() => {
  const first = readValue(view.value)

  return first === undefined ? undefined : [...first.items, ...(later.value?.items ?? [])]
})

const nextCursor = computed(() => (later.value === undefined ? readValue(view.value)?.nextCursor : later.value.nextCursor))

const registry = injectRegistry()

const reload = () => registry.refresh(sentFeedbackAtom(props.workspaceId))

const draftsView = computed(() => readView(draftsPage.value))

const sending = ref<string>()

const draftFailure = ref<string>()

const laterDrafts = shallowRef<{ readonly items: readonly FeedbackDraft[]; readonly nextCursor?: string }>()

const loadingMoreDrafts = ref(false)

const moreDraftsFailure = ref<string>()

let draftsGeneration = 0

watch(
  () => props.workspaceId,
  () => {
    sending.value = undefined
    draftFailure.value = undefined
  }
)

watch([() => props.workspaceId, () => readValue(draftsView.value)], () => {
  draftsGeneration += 1
  laterDrafts.value = undefined
  loadingMoreDrafts.value = false
  moreDraftsFailure.value = undefined
})

const draftItems = computed(() => {
  const first = readValue(draftsView.value)

  return first === undefined ? undefined : [...first.items, ...(laterDrafts.value?.items ?? [])]
})

const nextDraftsCursor = computed(() =>
  laterDrafts.value === undefined ? readValue(draftsView.value)?.nextCursor : laterDrafts.value.nextCursor
)

const loadDraftsPage = useAtomSet(() => feedbackDraftsPageAtom, { mode: 'promiseExit' })

const loadMoreDrafts = async () => {
  const cursor = nextDraftsCursor.value
  const generation = draftsGeneration

  if (cursor === undefined || loadingMoreDrafts.value) return
  loadingMoreDrafts.value = true
  moreDraftsFailure.value = undefined

  try {
    const exit = await loadDraftsPage({ workspaceId: props.workspaceId, cursor })

    if (generation !== draftsGeneration) return

    if (Exit.isFailure(exit)) {
      moreDraftsFailure.value = failureMessage(exit.cause)

      return
    }

    laterDrafts.value = {
      items: [...(laterDrafts.value?.items ?? []), ...exit.value.items],
      ...(exit.value.nextCursor === undefined ? undefined : { nextCursor: exit.value.nextCursor })
    }
  } finally {
    if (generation === draftsGeneration) loadingMoreDrafts.value = false
  }
}

const discard = useAtomSet(() => discardFeedbackDraftAtom, { mode: 'promiseExit' })

const reloadDrafts = () => registry.refresh(feedbackDraftsAtom(props.workspaceId))

const discardDraft = async (draft: FeedbackDraft) => {
  draftFailure.value = undefined
  const exit = await discard({ workspaceId: props.workspaceId, draftId: draft.id })

  if (Exit.isFailure(exit)) draftFailure.value = failureMessage(exit.cause)
  reloadDrafts()
}

const draftSent = () => {
  sending.value = undefined
  reloadDrafts()
  reload()
}

const loadPage = useAtomSet(() => sentFeedbackPageAtom, { mode: 'promiseExit' })

const loadMore = async () => {
  const cursor = nextCursor.value
  const generation = listGeneration

  if (cursor === undefined || loadingMore.value) return
  loadingMore.value = true
  moreFailure.value = undefined

  try {
    const exit = await loadPage({ workspaceId: props.workspaceId, cursor })

    if (generation !== listGeneration) return

    if (Exit.isFailure(exit)) {
      moreFailure.value = failureMessage(exit.cause)

      return
    }

    later.value = {
      items: [...(later.value?.items ?? []), ...exit.value.items],
      ...(exit.value.nextCursor === undefined ? undefined : { nextCursor: exit.value.nextCursor })
    }
  } finally {
    if (generation === listGeneration) loadingMore.value = false
  }
}

const statusLabels: Record<FeedbackStatus, string> = {
  received: 'Received',
  triaged: 'Triaged',
  in_progress: 'In progress',
  resolved: 'Resolved',
  declined: 'Declined',
  failed: 'Not sent'
}

const statusColors: Record<FeedbackStatus, 'neutral' | 'info' | 'success' | 'warning' | 'error'> = {
  received: 'neutral',
  triaged: 'info',
  in_progress: 'info',
  resolved: 'success',
  declined: 'warning',
  failed: 'error'
}

const summary = (item: SentFeedback) => {
  if (item.payload === undefined) return 'Sent by someone else in this Workspace; only its sender sees what it said.'

  return 'text' in item.payload
    ? item.payload.text.split('\n')[0]
    : `An agent's bug report from ${item.payload.evidence.failures.length} failed Run(s)`
}
</script>

<template>
  <div class="kitman-feedback-list">
    <section aria-label="Idea drafts" class="mb-6">
      <h3 class="font-medium">Drafts</h3>
      <p class="text-sm text-muted">Ideas agents drafted from Runs you may read. Nothing leaves until you send one as your own.</p>
      <UAlert
        v-if="draftsView.state === 'failed'"
        color="error"
        variant="soft"
        title="Idea drafts could not be read"
        :description="draftsView.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reloadDrafts }]"
        role="alert"
      />
      <UAlert v-if="draftFailure" color="error" variant="soft" title="The draft could not be discarded" :description="draftFailure" role="alert" />
      <template v-if="draftItems !== undefined">
        <p v-if="draftItems.length === 0" class="text-sm text-muted">No agent has drafted an idea for you to send.</p>
        <ul v-else aria-label="Idea drafts">
          <li v-for="draft in draftItems" :key="draft.id" :data-testid="`draft-${draft.id}`" class="py-3">
            <p class="whitespace-pre-wrap">{{ draft.text }}</p>
            <p class="mt-1 text-xs text-muted">
              Drafted <time :datetime="draft.createdAt">{{ draft.createdAt.slice(0, 10) }}</time> by an agent in Run
              <NuxtLink :to="`/runs/${draft.runId}`">{{ draft.runId }}</NuxtLink>
            </p>
            <SendFeedback v-if="sending === draft.id" class="mt-2" :workspace-id="workspaceId" :draft="draft" @sent="draftSent" />
            <div v-else class="mt-2 flex gap-2">
              <UButton label="Edit and send as mine" size="sm" @click="sending = draft.id" />
              <UButton label="Discard" size="sm" color="neutral" variant="outline" @click="discardDraft(draft)" />
            </div>
          </li>
        </ul>
        <UAlert v-if="moreDraftsFailure" color="error" variant="soft" title="More idea drafts could not be read" :description="moreDraftsFailure" role="alert" />
        <UButton v-if="nextDraftsCursor" color="neutral" variant="outline" :loading="loadingMoreDrafts" label="Show more drafts" @click="loadMoreDrafts" />
      </template>
    </section>
    <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">Reading this Workspace's Kitman Feedback…</p>
    <UAlert
      v-else-if="view.state === 'failed' || view.state === 'stale'"
      :color="view.state === 'failed' ? 'error' : 'warning'"
      variant="soft"
      icon="i-lucide-circle-alert"
      :title="view.state === 'failed' ? 'Kitman Feedback could not be read' : 'Kitman Feedback could not be read again'"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <template v-if="items !== undefined">
      <p v-if="items.length === 0" class="text-sm text-muted">This Workspace has sent no Kitman Feedback.</p>
      <ul v-else aria-label="Kitman Feedback sent">
        <li v-for="item in items" :key="item.id" :data-testid="`feedback-${item.id}`" class="py-3">
          <div class="flex flex-wrap items-center gap-2">
            <UBadge color="neutral" variant="outline" :label="item.kind === 'bug' ? 'Bug' : 'Idea'" />
            <UBadge :color="statusColors[item.status]" variant="soft" :label="statusLabels[item.status]" />
            <span>{{ summary(item) }}</span>
          </div>
          <p class="mt-1 text-xs text-muted">
            Sent <time :datetime="item.createdAt">{{ item.createdAt.slice(0, 10) }}</time> · Feedback {{ item.id }}
          </p>
          <p v-if="item.failureReason" class="mt-1 text-sm text-error">{{ item.failureReason }}</p>
          <dl v-if="item.resolution" class="mt-2 text-sm">
            <dt class="font-medium">Resolution</dt>
            <dd class="whitespace-pre-wrap">{{ item.resolution }}</dd>
            <template v-if="item.fixReleaseTag">
              <dt class="font-medium">Fixed in</dt>
              <dd>{{ item.fixReleaseTag }}</dd>
            </template>
          </dl>
        </li>
      </ul>
      <UAlert v-if="moreFailure" color="error" variant="soft" title="More Kitman Feedback could not be read" :description="moreFailure" role="alert" />
      <UButton v-if="nextCursor" color="neutral" variant="outline" :loading="loadingMore" label="Show more" @click="loadMore" />
    </template>
  </div>
</template>
