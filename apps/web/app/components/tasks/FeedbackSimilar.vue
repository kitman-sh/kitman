<script setup lang="ts">
import { AsyncResult, Atom, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { SimilarItem, SimilarResult } from '@kitman/core'
import type { KitmanClientError, TeamTask } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  isSafeInternalLink,
  RelatedWorkLexicalNotice,
  similarKindIcons,
  similarKindLabels,
  similarOwnerLabel
} from '~/utils/similar'
import {
  feedbackSimilarAtom,
  feedbackSimilarKey,
  recordSimilarClickAtom,
  taskFeedbackAtom
} from '~/utils/similar-atoms'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{
  readonly workspaceId: string
  readonly task: TeamTask
}>()

const headingId = computed(() => `possibly-same-${props.task.id}`)

const feedbackRef = useAtomValue(() => taskFeedbackAtom(props.task.id))

const feedback = computed(() => {
  const ref = readValue(readView(feedbackRef.value))

  return ref !== undefined && ref.teamId === props.task.team.id ? ref : undefined
})

const noSimilar = Atom.make(AsyncResult.initial<SimilarResult, KitmanClientError>(true))

const similar = useAtomValue(() =>
  feedback.value === undefined
    ? noSimilar
    : feedbackSimilarAtom(props.workspaceId)(feedbackSimilarKey(feedback.value.id, feedback.value.teamId))
)

const loadedTeams = useAtomValue(() => teamsAtom(feedback.value === undefined ? '' : props.workspaceId))

const teamList = computed(() => readValue(readView(loadedTeams.value))?.items ?? [props.task.team])

const view = computed(() => readView(similar.value))

const safeItems = computed(() =>
  view.value.state === 'ready' ? view.value.value.items.filter(item => isSafeInternalLink(item.link)) : []
)

const recordClick = useAtomSet(() => recordSimilarClickAtom, { mode: 'promiseExit' })

const onOpenItem = (item: SimilarItem) => {
  if (view.value.state !== 'ready') return

  const impressionId = view.value.value.impressionId

  if (impressionId === undefined) return

  void recordClick({
    workspaceId: props.workspaceId,
    click: {
      impressionId,
      ref: { kind: item.kind, id: item.id },
      rank: item.rank
    }
  })
}
</script>

<template>
  <section v-if="feedback" :aria-labelledby="headingId" class="space-y-2">
    <div class="flex flex-wrap items-center gap-2">
      <h2 :id="headingId" class="text-sm font-semibold">Possibly the same</h2>
      <UBadge
        v-if="view.state === 'ready' && view.value.mode === 'lexical_only'"
        color="neutral"
        variant="soft"
        size="sm"
        :label="RelatedWorkLexicalNotice"
      />
    </div>
    <div v-if="view.state === 'loading'" class="space-y-1.5" aria-busy="true" aria-label="Loading similar Feedback">
      <USkeleton v-for="index in 2" :key="index" class="h-8" />
    </div>
    <p v-else-if="view.state === 'failed'" class="text-xs text-muted" role="status">
      Duplicate candidates could not be loaded.
    </p>
    <p v-else-if="safeItems.length === 0" class="text-xs text-muted" role="status">
      No matching Feedback or Tasks yet.
    </p>
    <ul v-else class="space-y-1 text-sm">
      <li v-for="item in safeItems" :key="`${item.kind}:${item.id}`">
        <NuxtLink
          :to="item.link"
          class="flex min-h-8 min-w-0 items-center gap-2 rounded-md px-2 py-1 hover:bg-elevated"
          @click="onOpenItem(item)"
        >
          <UIcon :name="similarKindIcons[item.kind]" class="size-4 shrink-0 text-muted" aria-hidden="true" />
          <span class="shrink-0 text-xs text-muted">{{ similarKindLabels[item.kind] }}</span>
          <span class="min-w-0 flex-1 truncate">{{ item.title }}</span>
          <span class="shrink-0 text-xs text-muted">{{ similarOwnerLabel(item.owner, teamList) }}</span>
        </NuxtLink>
      </li>
    </ul>
    <p v-if="safeItems.length > 0" class="text-xs text-muted">
      Mark as a duplicate or add as related from Relations.
    </p>
  </section>
</template>
