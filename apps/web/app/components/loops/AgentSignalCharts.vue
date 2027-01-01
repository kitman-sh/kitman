<script setup lang="ts">
import type { SignalName, SignalQueryResult } from '@kitman/core'
import { formatAgentReportCount } from '~/utils/agent-report'
import {
  agentSignalGroupDimensions,
  agentSignalsPath,
  buildSignalChartSeries,
  chartableSignalNames,
  defaultAgentSignalGroupDimension,
  defaultSelectedSignals,
  formatSignalValue,
  isSignalQueryResult,
  runOrTaskSignalNames,
  signalGroupDimensionLabel,
  signalLabel,
  type AgentSignalGroupDimension,
  type SignalChartRow,
  type SignalChartSeries
} from '~/utils/agent-signals'
import { BrowserRequestError, browserFetchJson } from '~/utils/browser-request'

const props = defineProps<{
  readonly workspaceId: string
  readonly teamId: string
  readonly agentId: string
  readonly since: string
  readonly until?: string
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const groupBy = ref<AgentSignalGroupDimension>(defaultAgentSignalGroupDimension)

const selectedSignals = ref<SignalName[]>([...defaultSelectedSignals])

const toggleSignal = (signal: SignalName) => {
  if (selectedSignals.value.includes(signal))
    selectedSignals.value = selectedSignals.value.filter(item => item !== signal)
  else selectedSignals.value = [...selectedSignals.value, signal]
}

const signalsQuery = useQuery<SignalQueryResult>({
  queryKey: computed(() => [
    'kitman',
    'agent-signals',
    props.workspaceId,
    props.teamId,
    props.agentId,
    props.since,
    props.until ?? '',
    groupBy.value,
    selectedSignals.value.join(',')
  ]),
  enabled: useHydratedQueryEnabled(
    () =>
      Boolean(props.workspaceId) &&
      Boolean(props.agentId) &&
      Boolean(props.since) &&
      selectedSignals.value.length > 0
  ),
  retry: false,
  queryFn: async ({ signal }) => {
    const data = await browserFetchJson<SignalQueryResult>(
      'signalsQuery',
      `${apiBaseUrl}/v1${agentSignalsPath({
        workspaceId: props.workspaceId,
        teamId: props.teamId || undefined,
        agent: props.agentId,
        since: props.since,
        until: props.until,
        signals: selectedSignals.value,
        by: groupBy.value
      })}`,
      { credentials: 'include', signal }
    )

    if (!isSignalQueryResult(data)) throw new BrowserRequestError('signalsQuery', 'invalid_response')

    return data
  }
})

const countPalette = [
  'bg-primary',
  'bg-secondary',
  'bg-info',
  'bg-success',
  'bg-warning',
  'bg-error',
  'bg-neutral-500'
] as const

const chartCategoryClasses = (series: SignalChartSeries): ReadonlyMap<string, string> => {
  const labels = [...new Set(series.rows.flatMap(row => row.counts.map(entry => entry.label)))].toSorted(
    (left, right) => left.localeCompare(right)
  )

  return new Map(
    labels.map((label, index) => [label, countPalette[index % countPalette.length] ?? 'bg-neutral-500'])
  )
}

const charts = computed(() =>
  selectedSignals.value.map(signal => {
    const series = buildSignalChartSeries(signalsQuery.data.value, signal, groupBy.value)

    return {
      ...series,
      categoryClasses: chartCategoryClasses(series)
    }
  })
)

const groupByLabel = computed(() => signalGroupDimensionLabel(groupBy.value))

const chartTrackLeft = 10

const chartTrackWidth = 220

const chartHeight = 24

const chartCenterY = 12

const pointX = (ratio: number) => chartTrackLeft + ratio * chartTrackWidth

const countBarClass = (categoryClasses: ReadonlyMap<string, string>, label: string): string =>
  categoryClasses.get(label) ?? 'bg-neutral-500'

const rowStatsSummary = (row: SignalChartRow) => {
  const parts: string[] = []

  if (row.hasNumericStats) parts.push(`p50 ${row.medianLabel}`, `p90 ${row.p90Label}`)
  else if (row.counts.length > 0) parts.push(`${formatAgentReportCount(row.count)} reported`)
  else parts.push('no reported values')

  parts.push(`${formatAgentReportCount(row.unknown)} unknown`)

  return parts.join(' · ')
}

const rowChartLabel = (signal: SignalName, row: SignalChartRow) =>
  `${signalLabel(signal)} for ${row.label}: median ${row.medianLabel}, p90 ${row.p90Label}, ${formatAgentReportCount(row.unknown)} unknown`
</script>

<template>
  <section class="kitman-record-section space-y-5" aria-labelledby="agent-signals-heading">
    <div class="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h2 id="agent-signals-heading" class="text-base font-semibold text-highlighted">Signal charts</h2>
        <p class="mt-1 text-sm text-muted">
          Median, p90, and unknown counts from platform Signals grouped by {{ groupByLabel.toLowerCase() }}.
        </p>
      </div>
      <div class="space-y-1.5">
        <span class="block text-xs font-medium text-muted">Group by</span>
        <div class="flex flex-wrap gap-1.5" role="group" aria-label="Group signal charts by">
          <UButton
            v-for="dimension in agentSignalGroupDimensions"
            :key="dimension.value"
            type="button"
            size="xs"
            :color="groupBy === dimension.value ? 'primary' : 'neutral'"
            :variant="groupBy === dimension.value ? 'solid' : 'outline'"
            :aria-pressed="groupBy === dimension.value"
            :label="dimension.label"
            @click="groupBy = dimension.value"
          />
        </div>
      </div>
    </div>

    <div class="space-y-2">
      <div class="flex flex-wrap gap-1.5" role="group" aria-label="Signals to chart">
        <UButton
          v-for="signal in chartableSignalNames"
          :key="signal"
          type="button"
          size="xs"
          :color="selectedSignals.includes(signal) ? 'primary' : 'neutral'"
          :variant="selectedSignals.includes(signal) ? 'soft' : 'outline'"
          :aria-pressed="selectedSignals.includes(signal)"
          :label="signalLabel(signal)"
          :title="signal"
          @click="toggleSignal(signal)"
        />
      </div>
      <p class="text-xs text-muted">
        Run and Task signals ({{ runOrTaskSignalNames.join(', ') }}) can only be grouped by agent, loop, or arm.
      </p>
    </div>

    <div v-if="selectedSignals.length === 0" class="kitman-empty-ledger" role="status">
      <div>
        <UIcon name="i-lucide-chart-bar" />
        <strong>Choose a Signal</strong>
        <p>Select one or more platform Signals above to chart them by {{ groupByLabel.toLowerCase() }}.</p>
      </div>
    </div>
    <div v-else-if="signalsQuery.isPending.value" class="space-y-3" aria-label="Loading signal charts" aria-busy="true">
      <USkeleton v-for="skeleton in selectedSignals.length" :key="skeleton" class="h-32" />
    </div>
    <UAlert
      v-else-if="signalsQuery.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Signal charts are unavailable"
      :description="signalsQuery.error.value?.message"
      :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => signalsQuery.refetch() }]"
    />
    <div v-else class="grid gap-4 lg:grid-cols-2">
      <article
        v-for="chart in charts"
        :key="chart.signal"
        class="rounded-lg border border-default bg-elevated/40 p-4 space-y-4"
        :aria-labelledby="`signal-chart-${chart.signal.replaceAll('.', '-')}`"
        :data-signal-chart="chart.signal"
      >
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 :id="`signal-chart-${chart.signal.replaceAll('.', '-')}`" class="text-sm font-semibold text-highlighted">
              {{ chart.label }}
            </h3>
            <p class="font-mono text-xs text-muted">{{ chart.signal }} · by {{ groupByLabel.toLowerCase() }}</p>
          </div>
          <div class="flex flex-wrap items-center gap-2 text-xs text-muted tabular-nums">
            <span>{{ formatAgentReportCount(chart.totalCount) }} reported</span>
            <UBadge
              :color="chart.totalUnknown > 0 ? 'warning' : 'neutral'"
              variant="subtle"
              size="xs"
              :label="`${formatAgentReportCount(chart.totalUnknown)} unknown`"
            />
          </div>
        </div>

        <div v-if="chart.hasNumericStats" class="flex flex-wrap items-center gap-4 text-xs text-muted">
          <span class="inline-flex items-center gap-1.5">
            <span class="inline-block size-2.5 rounded-full bg-primary" aria-hidden="true" />
            Median (p50)
          </span>
          <span class="inline-flex items-center gap-1.5">
            <span class="inline-block size-2.5 rounded-full border-2 border-secondary bg-default" aria-hidden="true" />
            p90
          </span>
          <span class="ml-auto tabular-nums">Scale: 0 – {{ formatSignalValue(chart.signal, chart.maxValue) }}</span>
        </div>

        <p v-if="chart.rows.length === 0" class="py-4 text-sm text-muted" role="status">
          No {{ chart.label.toLowerCase() }} samples matched {{ agentId }} in this period.
        </p>

        <div v-else role="region" class="space-y-3" :aria-label="chart.ariaLabel">
          <div v-for="row in chart.rows" :key="row.id" class="space-y-1.5" :data-signal-group="row.label">
            <div class="flex flex-wrap items-baseline justify-between gap-2 text-sm">
              <span class="font-medium text-highlighted break-all">{{ row.label }}</span>
              <span class="text-xs text-muted tabular-nums">{{ rowStatsSummary(row) }}</span>
            </div>

            <svg
              v-if="row.hasNumericStats"
              :viewBox="`0 0 ${chartTrackWidth + chartTrackLeft * 2} ${chartHeight}`"
              class="h-6 w-full overflow-visible"
              role="img"
              :aria-label="rowChartLabel(chart.signal, row)"
            >
              <line
                :x1="chartTrackLeft"
                :x2="chartTrackLeft + chartTrackWidth"
                :y1="chartCenterY"
                :y2="chartCenterY"
                stroke="var(--ui-border-accented)"
                stroke-width="2"
                stroke-linecap="round"
              />
              <line
                v-if="row.median !== undefined && row.p90 !== undefined"
                :x1="pointX(row.medianRatio)"
                :x2="pointX(row.p90Ratio)"
                :y1="chartCenterY"
                :y2="chartCenterY"
                stroke="var(--ui-secondary)"
                stroke-width="6"
                stroke-linecap="round"
                opacity="0.35"
              />
              <circle
                v-if="row.median !== undefined"
                :cx="pointX(row.medianRatio)"
                :cy="chartCenterY"
                r="5"
                fill="var(--ui-primary)"
              />
              <circle
                v-if="row.p90 !== undefined"
                :cx="pointX(row.p90Ratio)"
                :cy="chartCenterY"
                r="5"
                fill="var(--ui-bg)"
                stroke="var(--ui-secondary)"
                stroke-width="2.5"
              />
            </svg>
            <div
              v-else-if="row.counts.length === 0"
              class="h-2 rounded-full border border-dashed border-accented bg-muted"
              aria-hidden="true"
            />

            <div v-if="row.counts.length > 0" class="space-y-1">
              <div class="flex h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                <div
                  v-for="entry in row.counts"
                  :key="entry.label"
                  :class="countBarClass(chart.categoryClasses, entry.label)"
                  :style="{ width: `${entry.ratio * 100}%` }"
                  :data-signal-segment="entry.label"
                />
              </div>
              <p class="text-xs text-muted tabular-nums">
                <template v-for="(entry, index) in row.counts" :key="entry.label">
                  <span v-if="index > 0" aria-hidden="true">{{ ' · ' }}</span>
                  <span class="inline-flex items-center gap-1" :data-signal-category="entry.label">
                    <span
                      class="inline-block size-2 rounded-full"
                      :class="countBarClass(chart.categoryClasses, entry.label)"
                      aria-hidden="true"
                    /><span>{{ entry.label }}: {{ formatAgentReportCount(entry.count) }}</span>
                  </span>
                </template>
              </p>
            </div>
          </div>
        </div>
      </article>
    </div>
  </section>
</template>
