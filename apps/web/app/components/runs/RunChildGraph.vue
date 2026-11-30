<script setup lang="ts">
import type { RunGraphNode, RunShow } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { graphNodesById } from '~/utils/run-page'

const props = defineProps<{
  readonly child: NonNullable<RunGraphNode['child']>
  readonly name: string
  readonly now: Date
}>()

const emit = defineEmits<{ select: [node: RunGraphNode, runId: string] }>()

const config = useRuntimeConfig()

const overview = useQuery<RunShow>({
  queryKey: computed(() => ['kitman', 'run', props.child.runId, 'overview']),
  queryFn: ({ signal }) =>
    browserFetchJson<RunShow>(
      'showRun',
      `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(props.child.runId)}/overview`,
      { credentials: 'include', signal }
    )
})

const shown = computed(() => overview.data.value)

const steps = computed(() => graphNodesById(shown.value?.graph))
</script>

<template>
  <div class="kitman-run-child" role="group" :aria-label="`${name} Steps`">
    <div class="kitman-run-child-head">
      <span>{{ child.loopTitle }} Run</span>
      <NuxtLink class="text-primary hover:underline" :to="`/runs/${encodeURIComponent(child.runId)}`">Open</NuxtLink>
    </div>
    <USkeleton v-if="overview.isPending.value" class="h-10" aria-label="Loading the Child Run’s Steps" />
    <p v-else-if="overview.isError.value" class="text-xs text-muted">Its Steps are unavailable.</p>
    <RunsRunOutline
      v-else-if="shown?.graph.outline"
      nested
      :nodes="shown.graph.outline"
      :steps="steps"
      :run-id="child.runId"
      :now="now"
      :scope="{ workspaceId: shown.run.workspaceId, teamId: shown.run.teamId }"
      :label="`${name} Steps`"
      @select="(node, runId) => emit('select', node, runId)"
    />
    <p v-else-if="overview.data.value?.graph.columns.length === 0" class="text-xs text-muted">No Steps yet.</p>
    <RunsRunGraph
      v-else-if="overview.data.value"
      :run-id="child.runId"
      :graph="overview.data.value.graph"
      :now="now"
      :within="name"
      @select="(node, runId) => emit('select', node, runId)"
    />
  </div>
</template>
