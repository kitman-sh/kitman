<script setup lang="ts">
import type { RunGraphNode } from '@kitman/core'
import type { RunTicketView } from '~/utils/run-page'

const props = defineProps<{
  readonly view: RunTicketView
  readonly runId: string
  readonly now: Date
  /** The Child Runs each node needs, as text. */
  readonly needs: ReadonlyMap<string, string>
}>()

const emit = defineEmits<{ select: [node: RunGraphNode, runId: string] }>()

const expanded = ref(false)

const reached = computed(() => props.view.steps.length > 0)
</script>

<template>
  <li :class="['kitman-run-node', 'kitman-run-node-ticket', `kitman-status-${view.status.role}`]">
    <button
      type="button"
      class="kitman-run-node-button"
      :aria-label="view.name"
      :aria-expanded="reached ? expanded : undefined"
      :disabled="!reached"
      @click="expanded = !expanded"
    >
      <RunsRunStatusGlyph :glyph="view.status.glyph" />
      <span class="kitman-run-node-name">{{ view.ticket.key }} {{ view.ticket.title }}</span>
      <span class="kitman-run-node-meta">{{ view.meta }}</span>
      <UIcon
        v-if="reached"
        :name="expanded ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
        class="kitman-run-node-chevron"
        aria-hidden="true"
      />
    </button>
    <ol v-if="expanded" class="kitman-run-child" :aria-label="`${view.ticket.key} Steps`">
      <RunsRunGraphNode
        v-for="step in view.steps"
        :key="step.node.id"
        :view="step"
        :run-id="runId"
        :now="now"
        :needs="needs.get(step.node.id)"
        @select="(node, id) => emit('select', node, id)"
      />
    </ol>
  </li>
</template>
