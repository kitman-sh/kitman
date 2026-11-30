<script setup lang="ts">
import type { RunGraphNode } from '@kitman/core'
import type { RunOutlineNode } from '@kitman/core/run-outline'

defineProps<{
  readonly nodes: readonly RunOutlineNode[]
  /** The Run graph's nodes by id; empty for a Loop's outline with no Run. */
  readonly steps: ReadonlyMap<string, RunGraphNode>
  readonly runId?: string
  readonly now: Date
  /** Where a call node finds the Loop it calls before its Child Run starts. */
  readonly scope: { readonly workspaceId: string; readonly teamId?: string | undefined }
  readonly label: string
  readonly nested?: boolean
}>()

const emit = defineEmits<{ select: [node: RunGraphNode, runId: string] }>()
</script>

<template>
  <ol :class="['kitman-run-outline', { 'kitman-run-outline-nested': nested }]" :aria-label="label">
    <RunsRunOutlineNode
      v-for="(node, index) in nodes"
      :key="`${index}:${node.at ?? node.steps?.[0] ?? node.label}`"
      :node="node"
      :steps="steps"
      :run-id="runId"
      :now="now"
      :scope="scope"
      @select="(step, runId) => emit('select', step, runId)"
    />
  </ol>
</template>
