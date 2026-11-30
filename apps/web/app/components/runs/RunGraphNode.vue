<script setup lang="ts">
import type { RunGraphNode } from '@kitman/core'
import type { RunGraphNodeView } from '~/utils/run-page'

const props = defineProps<{
  readonly view: RunGraphNodeView
  readonly runId: string
  readonly now: Date
  /** The Child Runs this one needs, as text. */
  readonly needs?: string | undefined
}>()

const emit = defineEmits<{ select: [node: RunGraphNode, runId: string] }>()

const expanded = ref(false)

const child = computed(() => props.view.node.child)

const attempts = computed(() => props.view.node.attempts.length)

const needsId = useId()

const fallbackId = useId()

const describedBy = computed(
  () => [props.view.fallback && fallbackId, props.needs && needsId].filter(Boolean).join(' ') || undefined
)
</script>

<template>
  <li :class="['kitman-run-node', `kitman-run-node-${view.node.kind}`, `kitman-status-${view.status.role}`, { 'kitman-run-node-expandable': child }]">
    <button
      type="button"
      class="kitman-run-node-button"
      :aria-label="view.name"
      :aria-describedby="describedBy"
      :data-step-run="runId"
      :data-step-node="view.node.id"
      @click="emit('select', view.node, runId)"
    >
      <RunsRunStatusGlyph :glyph="view.status.glyph" />
      <span class="kitman-run-node-name">{{ view.label }}</span>
      <span class="kitman-run-node-id" :title="view.node.id">{{ view.node.id }}</span>
      <span class="kitman-run-node-meta">{{ view.meta }}</span>
      <span v-if="attempts > 1" class="kitman-run-node-attempts" :title="`${attempts} attempts`">
        <UIcon name="i-lucide-rotate-ccw" />{{ attempts }}
      </span>
    </button>
    <UButton
      v-if="child"
      class="kitman-run-node-action"
      :icon="expanded ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
      color="neutral"
      variant="outline"
      size="xs"
      :aria-expanded="expanded"
      :aria-label="`${expanded ? 'Hide' : 'Show'} ${view.label}’s Steps, ${view.node.id}`"
      @click="expanded = !expanded"
    />
    <p v-if="view.fallback" :id="fallbackId" class="kitman-run-node-fallback">{{ view.fallback }}</p>
    <p v-if="needs" :id="needsId" class="kitman-run-node-needs">{{ needs }}</p>
    <RunsRunChildGraph
      v-if="child && expanded"
      :child="child"
      :name="`${view.label} (${view.node.id})`"
      :now="now"
      @select="(node, runId) => emit('select', node, runId)"
    />
  </li>
</template>
