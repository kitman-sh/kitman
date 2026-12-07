<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { FeedbackStatus, SentFeedback } from '@kitman/core'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { sentFeedbackAtom, sentFeedbackPageAtom } from '~/utils/kitman-feedback'

const props = defineProps<{ readonly workspaceId: string }>()

const firstPage = useAtomValue(() => sentFeedbackAtom(props.workspaceId))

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
  declined: 'Declined'
}

const statusColors: Record<FeedbackStatus, 'neutral' | 'info' | 'success' | 'warning'> = {
  received: 'neutral',
  triaged: 'info',
  in_progress: 'info',
  resolved: 'success',
  declined: 'warning'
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
