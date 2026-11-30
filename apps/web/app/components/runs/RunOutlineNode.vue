<script setup lang="ts">
import type { RunGraphNode } from '@kitman/core'
import type { RunOutlineNode } from '@kitman/core/run-outline'
import { outlineStatus, runOutlineNodeView } from '~/utils/run-page'

const props = defineProps<{
  readonly node: RunOutlineNode
  readonly steps: ReadonlyMap<string, RunGraphNode>
  readonly runId?: string | undefined
  readonly now: Date
  readonly scope: { readonly workspaceId: string; readonly teamId?: string | undefined }
}>()

const emit = defineEmits<{ select: [node: RunGraphNode, runId: string] }>()

const child = computed(() => view.value.step?.child)

/** A defined Step and a call open on request; every other part shows what is inside it. */
const opens = computed(
  () =>
    (props.node.kind === 'step' && (props.node.nodes?.length ?? 0) > 0) ||
    (props.node.kind === 'call' && (child.value !== undefined || props.node.loop !== undefined))
)

const open = ref(false)

const visits = computed(() => props.node.visits ?? [])

/** The visit shown, by index; the latest until one is picked. */
const picked = ref<number | undefined>(undefined)

const shownVisit = computed(() => (picked.value === undefined ? undefined : visits.value[picked.value]))

const inner = computed(() => shownVisit.value?.nodes ?? props.node.nodes ?? [])

/** A defined Step opens the record of the visit shown. */
const shown = computed((): RunOutlineNode => {
  const visit = shownVisit.value

  if (visit === undefined) return props.node

  return {
    ...props.node,
    state: visit.state,
    ...(props.node.kind === 'step' ? { steps: visit.steps ?? [] } : undefined)
  }
})

const view = computed(() => runOutlineNodeView(shown.value, props.steps, props.now))

const showsInner = computed(() => (opens.value ? open.value && props.node.kind === 'step' : inner.value.length > 0))

const select = () => {
  const step = view.value.step

  if (step !== undefined && props.runId !== undefined) emit('select', step, props.runId)
}

/** A branch side beside the one taken; the paths of `all` and `first` are not alternatives that rule each other out. */
const decided = (taken: boolean) =>
  props.node.kind === 'branch' && !taken && (props.node.paths ?? []).some(path => path.taken)
</script>

<template>
  <li
    :class="[
      'kitman-run-outline-node',
      `kitman-run-outline-${node.kind}`,
      `kitman-status-${view.status.role}`,
      { 'kitman-run-outline-faint': shown.state === 'not_taken', 'kitman-run-outline-unlisted': node.unlisted }
    ]"
  >
    <div class="kitman-run-outline-row">
      <component
        :is="view.step && runId ? 'button' : 'div'"
        :type="view.step && runId ? 'button' : undefined"
        class="kitman-run-outline-item"
        :aria-label="view.name"
        :data-step-run="runId"
        :data-step-node="view.step?.id"
        @click="select"
      >
        <RunsRunStatusGlyph :glyph="view.status.glyph" />
        <span class="kitman-run-outline-label">{{ view.text }}</span>
        <span class="kitman-run-outline-state">{{ view.status.label }}</span>
        <span v-if="view.meta" class="kitman-run-outline-meta">{{ view.meta }}</span>
      </component>
      <UButton
        v-if="opens"
        class="kitman-run-outline-open"
        :icon="open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
        color="neutral"
        variant="outline"
        size="xs"
        :aria-expanded="open"
        :aria-label="`${open ? 'Hide' : 'Show'} the Steps inside ${node.label}`"
        @click="open = !open"
      />
    </div>
    <div v-if="visits.length > 1 || (visits.length === 1 && (node.kind === 'repeat' || node.kind === 'many'))" class="kitman-run-outline-visits" role="group" :aria-label="`Visits of ${node.label}`">
      <button
        v-for="(visit, index) in visits"
        :key="`${index}:${visit.label}`"
        type="button"
        :aria-label="`${visit.label}, ${outlineStatus(visit.state).label.toLowerCase()}`"
        :aria-pressed="(picked ?? visits.length - 1) === index"
        @click="picked = index"
      >
        <RunsRunStatusGlyph :glyph="outlineStatus(visit.state).glyph" />
        {{ visit.label }}
      </button>
    </div>
    <template v-if="node.tried">
      <p class="kitman-run-outline-condition">tried</p>
      <RunsRunOutline nested :nodes="node.tried" :steps="steps" :run-id="runId" :now="now" :scope="scope" :label="`What ${node.label} tries`" @select="(step, id) => emit('select', step, id)" />
    </template>
    <div
      v-for="(path, index) in node.paths ?? []"
      :key="`${index}:${path.label}`"
      :class="['kitman-run-outline-path', { 'kitman-run-outline-path-taken': path.taken, 'kitman-run-outline-faint': decided(path.taken) }]"
    >
      <p class="kitman-run-outline-condition"><code>{{ path.label }}</code><span v-if="path.taken"> · taken</span></p>
      <RunsRunOutline nested :nodes="path.nodes" :steps="steps" :run-id="runId" :now="now" :scope="scope" :label="`When ${path.label}`" @select="(step, id) => emit('select', step, id)" />
    </div>
    <RunsRunOutline
      v-if="showsInner"
      nested
      :nodes="inner"
      :steps="steps"
      :run-id="runId"
      :now="now"
      :scope="scope"
      :label="`Inside ${node.label}${shownVisit ? `, ${shownVisit.label}` : ''}`"
      @select="(step, id) => emit('select', step, id)"
    />
    <template v-if="node.kind === 'call' && open">
      <RunsRunChildGraph v-if="child" :child="child" :name="node.label" :now="now" @select="(step, id) => emit('select', step, id)" />
      <RunsRunLoopOutline v-else-if="node.loop" :loop-id="node.loop" :scope="scope" :now="now" />
    </template>
  </li>
</template>
