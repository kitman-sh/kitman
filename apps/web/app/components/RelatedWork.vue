<script setup lang="ts">
import { useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { SimilarItem, SimilarKind } from '@kitman/core'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  isSafeInternalLink,
  RelatedWorkLexicalNotice,
  similarKindIcons,
  similarKindLabels,
  similarOwnerLabel
} from '~/utils/similar'
import { recordSimilarClickAtom, similarAtom, similarSourceKey } from '~/utils/similar-atoms'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{
  readonly workspaceId: string
  readonly kind: Extract<SimilarKind, 'task' | 'memory' | 'decision'>
  readonly id: string
  readonly scopeTeamId?: string | undefined
  readonly teams?: readonly { readonly id?: string; readonly name: string }[] | undefined
}>()

const headingId = computed(() => `related-${props.kind}-${props.id}`)

const similar = useAtomValue(() =>
  similarAtom(props.workspaceId)(similarSourceKey(props.kind, props.id, props.scopeTeamId))
)

const loadedTeams = useAtomValue(() => teamsAtom(props.teams === undefined ? props.workspaceId : ''))

const teamList = computed(() => props.teams ?? readValue(readView(loadedTeams.value))?.items ?? [])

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
  <section :aria-labelledby="headingId" class="space-y-2">
    <div class="flex flex-wrap items-center gap-2">
      <h2 :id="headingId" class="text-sm font-semibold">Related</h2>
      <UBadge
        v-if="view.state === 'ready' && view.value.mode === 'lexical_only'"
        color="neutral"
        variant="soft"
        size="sm"
        :label="RelatedWorkLexicalNotice"
      />
    </div>
    <div v-if="view.state === 'loading'" class="space-y-1.5" aria-busy="true" aria-label="Loading related work">
      <USkeleton v-for="index in 2" :key="index" class="h-8" />
    </div>
    <p v-else-if="view.state === 'failed'" class="text-xs text-muted" role="status">
      Related work could not be loaded.
    </p>
    <p v-else-if="safeItems.length === 0" class="text-xs text-muted" role="status">
      No related work yet.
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
  </section>
</template>
