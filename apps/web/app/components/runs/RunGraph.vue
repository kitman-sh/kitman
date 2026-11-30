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

const columns = computed(() => runPipeline(props.graph, props.now, props.lines))

const offersColumn = 'Offers'

const columnName = (name: string) => (props.within === undefined ? name : `${props.within}, ${name}`)

const needs = computed(() => needsText(props.graph))

const edges = computed(() => (props.lines === 'dependencies' ? needsEdges(props.graph) : []))

const root = useTemplateRef<HTMLElement>('root')

const columnElements = useTemplateRef<HTMLElement[]>('column')

const paths = ref<readonly string[]>([])

const rowStarts = ref<ReadonlySet<string>>(new Set())

const wrapsInRows = (graph: HTMLElement) => getComputedStyle(graph).flexDirection === 'row'

function markRowStarts(graph: HTMLElement) {
  const columnBoxes = [...graph.querySelectorAll<HTMLElement>(':scope > .kitman-run-column')]

  const starts = wrapsInRows(graph)
    ? columnBoxes.filter((column, index) => index > 0 && column.offsetTop > (columnBoxes[index - 1]?.offsetTop ?? 0))
    : []

  const keys = new Set(starts.map(column => column.dataset.column ?? ''))

  if (keys.size !== rowStarts.value.size || [...keys].some(key => !rowStarts.value.has(key))) rowStarts.value = keys
}

function drawEdges() {
  const graph = root.value

  if (graph !== null) markRowStarts(graph)

  if (graph === null || edges.value.length === 0) {
    paths.value = []

    return
  }

  const box = graph.getBoundingClientRect()

  const endpoint = (nodeId: string) => {
    const node = graph.querySelector(`[data-step-run="${CSS.escape(props.runId)}"][data-step-node="${CSS.escape(nodeId)}"]`)

    return node === null ? undefined : { rect: node.getBoundingClientRect(), row: node.closest<HTMLElement>('.kitman-run-column')?.offsetTop }
  }

  paths.value = edges.value.flatMap(({ from, to }) => {
    const fromEnd = endpoint(from.id)
    const toEnd = endpoint(to.id)

    if (fromEnd === undefined || toEnd === undefined) return []
    const needing = fromEnd.rect
    const needed = toEnd.rect
    const middle = (rect: DOMRect) => rect.top + rect.height / 2 - box.top

    if (from.column === to.column) {
      const x = needed.left - box.left

      return [`M${x} ${middle(needed)} C ${x - 24} ${middle(needed)}, ${x - 24} ${middle(needing)}, ${x} ${middle(needing)}`]
    }

    if (fromEnd.row !== toEnd.row) {
      const [upper, lower] = needed.top < needing.top ? [needed, needing] : [needing, needed]
      const x1 = upper.left + upper.width / 2 - box.left
      const y1 = upper.bottom - box.top
      const x2 = lower.left + lower.width / 2 - box.left
      const y2 = lower.top - box.top
      const bend = (y2 - y1) / 2

      return [`M${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`]
    }

    const [left, right] = needed.left < needing.left ? [needed, needing] : [needing, needed]
    const x1 = left.right - box.left
    const x2 = right.left - box.left
    const bend = (x2 - x1) / 2

    return [`M${x1} ${middle(left)} C ${x1 + bend} ${middle(left)}, ${x2 - bend} ${middle(right)}, ${x2} ${middle(right)}`]
  })
}

watch([edges, () => columns.value.length, () => props.offers?.length], drawEdges, { flush: 'post' })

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
      :key="column.key"
      :class="['kitman-run-column', { 'kitman-run-column-parallel': column.label, 'kitman-run-column-row-start': rowStarts.has(column.name) }]"
      :data-column="column.name"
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
      <RunsRunTicket
        v-for="view in column.tickets"
        :key="view.ticket.key"
        :view="view"
        :run-id="runId"
        :now="now"
        :needs="needs"
        @select="(node, runId) => emit('select', node, runId)"
      />
    </ol>
    <ol
      v-if="offers?.length"
      :class="['kitman-run-column', { 'kitman-run-column-row-start': rowStarts.has(offersColumn) }]"
      :data-column="offersColumn"
      aria-label="Offers"
    >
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
