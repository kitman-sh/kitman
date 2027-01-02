<script setup lang="ts">
import { useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { RelationSuggestionItem } from '@kitman/core'
import type { KitmanClientError, TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage, readView } from '~/utils/kitman-atoms'
import {
  acceptTaskSuggestionAtom,
  dismissTaskSuggestionAtom,
  taskSuggestionsAtom,
  verdictColors,
  verdictLabels
} from '~/utils/relation-suggestions'
import { isSafeInternalLink, RelatedWorkLexicalNotice } from '~/utils/similar'
import { recordSimilarClickAtom } from '~/utils/similar-atoms'

const props = defineProps<{ readonly workspaceId: string; readonly task: TeamTask }>()

const suggestions = useAtomValue(() => taskSuggestionsAtom(props.workspaceId)(props.task.id))

const view = computed(() => readView(suggestions.value))

const items = computed(() =>
  view.value.state === 'ready'
    ? view.value.value.items.filter(item => isSafeInternalLink(item.candidate.link))
    : []
)

const accept = useAtomSet(() => acceptTaskSuggestionAtom, { mode: 'promiseExit' })

const dismiss = useAtomSet(() => dismissTaskSuggestionAtom, { mode: 'promiseExit' })

const recordClick = useAtomSet(() => recordSimilarClickAtom, { mode: 'promiseExit' })

const currentImpressionId = computed(() =>
  view.value.state === 'ready' ? view.value.value.impressionId : undefined
)

const onOpenCandidate = (item: RelationSuggestionItem) => {
  const impressionId = currentImpressionId.value

  if (impressionId === undefined || item.rank === undefined) return

  void recordClick({
    workspaceId: props.workspaceId,
    click: {
      impressionId,
      ref: { kind: 'task', id: item.candidateTaskId },
      rank: item.rank
    }
  })
}

type PendingAction = {
  readonly candidateTaskId: string
  readonly kind: 'duplicate' | 'related' | 'dismiss'
}

const pendingAction = ref<PendingAction>()

const toast = useToast()

const reportFailure = (title: string) => (exit: Exit.Exit<unknown, KitmanClientError>) => {
  if (Exit.isFailure(exit))
    toast.add({ title, description: failureMessage(exit.cause), color: 'error', icon: 'i-lucide-circle-alert' })
}

const decideAccept = async (item: RelationSuggestionItem, kind: 'duplicate' | 'related') => {
  if (pendingAction.value !== undefined) return

  pendingAction.value = { candidateTaskId: item.candidateTaskId, kind }

  try {
    const exit = await accept({
      workspaceId: props.workspaceId,
      taskId: props.task.id,
      candidateTaskId: item.candidateTaskId,
      kind,
      impressionId: currentImpressionId.value
    })

    reportFailure('The suggestion could not be accepted')(exit)

    if (Exit.isSuccess(exit))
      toast.add({
        title:
          kind === 'duplicate'
            ? `Linked as duplicate of ${item.candidate.key}`
            : `Linked as related to ${item.candidate.key}`,
        color: 'success',
        icon: kind === 'duplicate' ? 'i-lucide-copy' : 'i-lucide-link-2'
      })
  } finally {
    pendingAction.value = undefined
  }
}

const decideDismiss = async (item: RelationSuggestionItem) => {
  if (pendingAction.value !== undefined) return

  pendingAction.value = { candidateTaskId: item.candidateTaskId, kind: 'dismiss' }

  try {
    const exit = await dismiss({
      workspaceId: props.workspaceId,
      taskId: props.task.id,
      candidateTaskId: item.candidateTaskId,
      impressionId: currentImpressionId.value
    })

    reportFailure('The suggestion could not be dismissed')(exit)
  } finally {
    pendingAction.value = undefined
  }
}
</script>

<template>
  <section
    v-if="view.state === 'loading' || items.length > 0"
    aria-labelledby="task-relation-suggestions"
    class="space-y-2 rounded-md border border-default p-3"
  >
    <div class="flex flex-wrap items-center gap-2">
      <h2 id="task-relation-suggestions" class="text-sm font-semibold">Possibly the same work</h2>
      <UBadge
        v-if="view.state === 'ready' && view.value.mode === 'lexical_only'"
        color="neutral"
        variant="soft"
        size="sm"
        :label="RelatedWorkLexicalNotice"
      />
    </div>
    <div v-if="view.state === 'loading'" class="space-y-1.5" aria-busy="true" aria-label="Checking for similar Tasks">
      <USkeleton class="h-10" />
    </div>
    <ul v-else class="space-y-2">
      <li
        v-for="item in items"
        :key="item.candidateTaskId"
        class="space-y-2 rounded-md border border-default/60 p-2.5 text-sm"
      >
        <div class="flex flex-wrap items-start justify-between gap-2">
          <NuxtLink
            :to="item.candidate.link"
            class="flex min-w-0 flex-1 items-center gap-2 rounded-md hover:underline"
            @click="onOpenCandidate(item)"
          >
            <span class="shrink-0 font-mono text-xs text-muted">{{ item.candidate.key }}</span>
            <span class="min-w-0 truncate font-medium">{{ item.candidate.title }}</span>
            <span class="shrink-0 text-xs text-muted">{{ item.candidate.team.name }}</span>
          </NuxtLink>
          <div class="flex shrink-0 items-center gap-1.5">
            <UBadge
              v-if="item.verdict"
              :color="verdictColors[item.verdict]"
              variant="soft"
              size="sm"
              :label="verdictLabels[item.verdict]"
            />
            <UBadge color="neutral" variant="outline" size="sm" :label="item.candidate.stateName" />
          </div>
        </div>
        <p v-if="item.reason" class="text-xs text-muted">{{ item.reason }}</p>
        <div class="flex flex-wrap items-center gap-2">
          <UButton
            label="Mark duplicate of"
            icon="i-lucide-copy"
            size="xs"
            color="neutral"
            variant="outline"
            :loading="pendingAction?.candidateTaskId === item.candidateTaskId && pendingAction?.kind === 'duplicate'"
            :disabled="pendingAction !== undefined"
            :title="pendingAction !== undefined ? 'Wait until the current action finishes' : undefined"
            @click="decideAccept(item, 'duplicate')"
          />
          <UButton
            label="Mark related"
            icon="i-lucide-link-2"
            size="xs"
            color="neutral"
            variant="outline"
            :loading="pendingAction?.candidateTaskId === item.candidateTaskId && pendingAction?.kind === 'related'"
            :disabled="pendingAction !== undefined"
            :title="pendingAction !== undefined ? 'Wait until the current action finishes' : undefined"
            @click="decideAccept(item, 'related')"
          />
          <UButton
            label="Not the same"
            icon="i-lucide-x"
            size="xs"
            color="neutral"
            variant="ghost"
            :loading="pendingAction?.candidateTaskId === item.candidateTaskId && pendingAction?.kind === 'dismiss'"
            :disabled="pendingAction !== undefined"
            :title="pendingAction !== undefined ? 'Wait until the current action finishes' : undefined"
            @click="decideDismiss(item)"
          />
        </div>
      </li>
    </ul>
  </section>
</template>
