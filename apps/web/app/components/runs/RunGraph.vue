<script setup lang="ts">
import type { RunActionSummary, RunGraph, RunGraphNode } from '@kitman/core'
import { needsEdges, needsText, type GraphLines } from '~/utils/run-needs'
import { runPipeline } from '~/utils/run-page'

const props = defineProps<{
  readonly runId: string
  readonly graph: RunGraph
  readonly now: Date
  readonly lines?: GraphLines | undefined
  /** Names a Child Run's columns apart from its parent's. */
  readonly within?: string
  readonly end?: string
  readonly offers?: readonly RunActionSummary[]
  readonly pending?: boolean
}>()

const emit = defineEmits<{ select: [node: RunGraphNode, runId: string]; offer: [action: RunActionSummary] }>()

const columns = computed(() => runPipeline(props.graph, props.now))

const columnName = (name: string) => (props.within === undefined ? name : `${props.within}, ${name}`)

const needs = computed(() => needsText(props.graph))

const edges = computed(() => (props.lines === 'dependencies' ? needsEdges(props.graph) : []))

const root = useTemplateRef<HTMLElement>('root')

const columnElements = useTemplateRef<HTMLElement[]>('column')

const paths = ref<readonly string[]>([])

function drawEdges() {
  const graph = root.value

  if (graph === null || edges.value.length === 0) {
    paths.value = []

    return
  }

  const box = graph.getBoundingClientRect()

  const at = (nodeId: string) =>
    graph
      .querySelector(`[data-step-run="${CSS.escape(props.runId)}"][data-step-node="${CSS.escape(nodeId)}"]`)
      ?.getBoundingClientRect()

  paths.value = edges.value.flatMap(({ from, to }) => {
    const needing = at(from.id)
    const needed = at(to.id)

    if (needing === undefined || needed === undefined) return []
    const middle = (rect: DOMRect) => rect.top + rect.height / 2 - box.top

    if (from.column === to.column) {
      const x = needed.left - box.left

      return [`M${x} ${middle(needed)} C ${x - 24} ${middle(needed)}, ${x - 24} ${middle(needing)}, ${x} ${middle(needing)}`]
    }

    const [left, right] = to.column < from.column ? [needed, needing] : [needing, needed]
    const x1 = left.right - box.left
    const x2 = right.left - box.left
    const bend = (x2 - x1) / 2

    return [`M${x1} ${middle(left)} C ${x1 + bend} ${middle(left)}, ${x2 - bend} ${middle(right)}, ${x2} ${middle(right)}`]
  })
}

watch(edges, drawEdges, { flush: 'post' })

onMounted(drawEdges)

useResizeObserver(() => [root.value, ...(columnElements.value ?? [])], drawEdges)
</script>

<template>
  <div
    ref="root"
    :class="['kitman-run-graph', { 'kitman-run-graph-nested': within, 'kitman-run-graph-dependencies': lines === 'dependencies' }]"
  >
    <svg v-if="paths.length" class="kitman-run-needs" aria-hidden="true">
      <path v-for="(path, index) in paths" :key="index" :d="path" />
    </svg>
    <ol
      v-for="column in columns"
      ref="column"
      :key="column.name"
      :class="['kitman-run-column', { 'kitman-run-column-parallel': column.label }]"
      :aria-label="columnName(column.name)"
    >
      <li class="kitman-run-column-label" aria-hidden="true">{{ column.label }}</li>
      <RunsRunGraphNode
        v-for="view in column.nodes"
        :key="view.node.id"
        :view="view"
        :run-id="runId"
        :now="now"
        :needs="needs.get(view.node.id)"
        @select="(node, runId) => emit('select', node, runId)"
      />
    </ol>
    <ol v-if="offers?.length" class="kitman-run-column" aria-label="Offers">
      <li class="kitman-run-column-label" aria-hidden="true">optional</li>
      <li v-for="offer in offers" :key="offer.id" class="kitman-run-node kitman-run-node-offer">
        <UButton
          class="kitman-run-node-button"
          icon="i-lucide-play"
          color="neutral"
          variant="outline"
          :loading="pending"
          :aria-label="`Start ${offer.title}, an offer`"
          @click="emit('offer', offer)"
        >
          <span class="kitman-run-node-name">{{ offer.title }}</span>
          <span class="kitman-run-node-meta">Offer{{ offer.loop ? ` · starts ${offer.loop}` : '' }}</span>
        </UButton>
      </li>
    </ol>
    <p v-if="end" class="kitman-run-endcap"><span class="kitman-run-endcap-dash" aria-hidden="true" />{{ end }}</p>
  </div>
</template>
