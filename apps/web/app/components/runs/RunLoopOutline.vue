<script setup lang="ts">
import type { LoopDetail } from '@kitman/core'
import { runOutline } from '@kitman/core/run-outline'
import { browserFetchJson } from '~/utils/browser-request'
import { programCatalogPath } from '~/utils/program-catalog'

const props = defineProps<{
  readonly loopId: string
  readonly scope: { readonly workspaceId: string; readonly teamId?: string | undefined }
  readonly now: Date
}>()

const config = useRuntimeConfig()

const loop = useQuery<LoopDetail>({
  queryKey: computed(() => ['kitman', 'program-loop', props.scope.workspaceId, props.scope.teamId ?? '', props.loopId]),
  queryFn: ({ signal }) =>
    browserFetchJson<LoopDetail>(
      'showProgramLoop',
      `${config.public.kitmanApiBaseUrl}/v1${programCatalogPath('program-loops', props.scope.workspaceId, props.scope.teamId || undefined, props.loopId)}`,
      { credentials: 'include', signal }
    )
})

const none = new Map()

const outline = computed(() => {
  const read = loop.data.value?.resolved?.outline

  return read === undefined ? undefined : runOutline(read)
})
</script>

<template>
  <div class="kitman-run-child" role="group" :aria-label="`${loopId}'s outline`">
    <div class="kitman-run-child-head"><span>Loop {{ loopId }}, not started</span></div>
    <USkeleton v-if="loop.isPending.value" class="h-10" aria-label="Loading the Loop’s outline" />
    <p v-else-if="loop.isError.value" class="text-xs text-muted">Its outline is unavailable.</p>
    <p v-else-if="outline === undefined" class="text-xs text-muted">This Loop was built before outlines; its Steps appear when its Child Run reaches them.</p>
    <RunsRunOutline v-else nested :nodes="outline" :steps="none" :now="now" :scope="scope" :label="`${loopId}'s Steps`" />
  </div>
</template>
