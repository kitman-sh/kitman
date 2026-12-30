<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { Measure } from '@kitman-sh/sdk/effect'
import { readValue } from '~/utils/kitman-atoms'
import { measureChart, measureDirectionLabel, measureLatest, recordMeasureAtom, visionMeasuresAtom } from '~/utils/visions'

const props = defineProps<{ workspaceId: string; visionId: string; activatedAt?: string }>()

const registry = injectRegistry()

const measures = useAtomValue(() => visionMeasuresAtom(props.workspaceId)(props.visionId))

const view = useReadViewForgettingRefused(() => measures.value)

const charted = computed(() =>
  (readValue(view.value)?.items ?? []).map(measure => ({
    measure,
    chart: measureChart(measure),
    latest: measureLatest(measure)
  }))
)

const chartLabel = (measure: Measure) =>
  `${measure.name}: ${measure.values.length} ${measure.values.length === 1 ? 'value' : 'values'}${props.activatedAt === undefined ? '' : ' since the Vision first became active'}`

const reload = () => registry.refresh(visionMeasuresAtom(props.workspaceId)(props.visionId))

const record = useAtomAction(recordMeasureAtom)

const drafts = reactive<Record<string, string | number>>({})

async function save(measure: Measure) {
  const given = String(drafts[measure.id] ?? '').trim()
  const value = Number(given)

  if (given === '' || !Number.isFinite(value)) return

  if (
    await record.run({
      workspaceId: props.workspaceId,
      visionId: props.visionId,
      measureId: measure.id,
      value: { value }
    })
  )
    drafts[measure.id] = ''
}
</script>

<template>
  <section class="space-y-3" aria-labelledby="vision-measures">
    <h2 id="vision-measures" class="kitman-section-title">Measures</h2>
    <UAlert
      v-if="record.failure.value"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Value not recorded"
      :description="record.failure.value"
      role="alert"
    />
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading the measures">
      <USkeleton class="h-10" />
      <USkeleton class="h-10" />
    </div>
    <UEmpty
      v-else-if="view.state === 'failed'"
      icon="i-lucide-circle-alert"
      title="The measures could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <template v-else>
      <UAlert
        v-if="view.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        title="Showing the measures as last read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      />
      <UEmpty
        v-if="charted.length === 0"
        icon="i-lucide-gauge"
        title="No measures yet"
        description="Measures show how this Vision moves toward its targets."
      />
      <ul v-else class="space-y-3" aria-label="Measures">
        <li
          v-for="{ measure, chart, latest } in charted"
          :key="measure.id"
          class="kitman-vision-measure flex flex-wrap items-center gap-4"
        >
          <div class="min-w-48 flex-1 space-y-1">
            <p class="font-medium">{{ measure.name }}</p>
            <p class="text-xs text-muted tabular-nums">
              <span :class="{ 'text-warning': latest.warning }">Latest: {{ latest.label }}</span>
              · <span>Target: {{ measure.target }}</span> · <span>{{ measureDirectionLabel(measure) }}</span>
            </p>
            <p v-if="latest.warning" class="text-xs text-warning">{{ latest.warning }}</p>
            <p v-if="measure.counts" class="text-xs text-muted" data-measure-counts>{{ measure.counts }}</p>
          </div>
          <svg
            v-if="chart"
            :width="chart.width"
            :height="chart.height"
            role="img"
            :aria-label="chartLabel(measure)"
            class="overflow-visible text-primary"
          >
            <line
              x1="0"
              :x2="chart.width"
              :y1="chart.targetY"
              :y2="chart.targetY"
              class="stroke-current opacity-30"
              stroke-dasharray="4 3"
            />
            <polyline :points="chart.points" fill="none" class="stroke-current" stroke-width="2" />
            <circle :cx="chart.newest.x" :cy="chart.newest.y" r="3" class="fill-current" />
          </svg>
          <form v-if="measure.source === 'recorded'" class="flex items-center gap-2" @submit.prevent="save(measure)">
            <label :for="`measure-value-${measure.id}`" class="sr-only">Record a value of {{ measure.name }}</label>
            <UInput
              :id="`measure-value-${measure.id}`"
              v-model="drafts[measure.id]"
              type="number"
              step="any"
              size="sm"
              class="w-28"
              :placeholder="measure.unit || 'Value'"
            />
            <UButton type="submit" size="sm" color="neutral" variant="outline" label="Record" :loading="record.pending.value" />
          </form>
          <span v-else class="text-xs text-muted">Kitman records this</span>
        </li>
      </ul>
    </template>
  </section>
</template>
