<script setup lang="ts">
import type { AgentReport } from '@kitman/core'
import AgentSignalCharts from '~/components/loops/AgentSignalCharts.vue'
import {
  agentReportPath,
  agentReportRows,
  formatAgentReportAttemptsToServe,
  formatAgentReportCount,
  formatAgentReportCounts,
  formatAgentReportFallback,
  formatAgentReportLatency,
  formatAgentReportTokens,
  validateAgentReportPeriod
} from '~/utils/agent-report'
import { browserFetchJson } from '~/utils/browser-request'

const props = defineProps<{
  readonly workspaceId: string
  readonly teamId: string
  readonly agentId: string
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const sinceInput = ref('')

const untilInput = ref('')

const period = computed(() => validateAgentReportPeriod(sinceInput.value, untilInput.value))

const periodReady = computed(() => period.value.since !== undefined && period.value.error === undefined)

const hasPeriodInput = computed(() => sinceInput.value.trim().length > 0 || untilInput.value.trim().length > 0)

const clearPeriod = () => {
  sinceInput.value = ''
  untilInput.value = ''
}

const report = useQuery<AgentReport>({
  queryKey: computed(() => [
    'kitman',
    'agent-report',
    props.workspaceId,
    props.teamId,
    props.agentId,
    period.value.since ?? '',
    period.value.until ?? ''
  ]),
  enabled: useHydratedQueryEnabled(
    () => Boolean(props.workspaceId) && Boolean(props.agentId) && periodReady.value
  ),
  retry: false,
  queryFn: ({ signal }) =>
    browserFetchJson<AgentReport>(
      'reportAgents',
      `${apiBaseUrl}/v1${agentReportPath({
        workspaceId: props.workspaceId,
        teamId: props.teamId || undefined,
        agent: props.agentId,
        since: period.value.since ?? '',
        until: period.value.until
      })}`,
      { credentials: 'include', signal }
    )
})

const rows = computed(() => (report.data.value === undefined ? [] : agentReportRows(report.data.value)))
</script>

<template>
  <div class="space-y-5">
    <section class="kitman-record-section space-y-5" aria-labelledby="agent-report-heading">
    <div class="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h2 id="agent-report-heading" class="text-base font-semibold text-highlighted">Report</h2>
        <p class="mt-1 text-sm text-muted">
          Performance for the {{ agentId }} family grouped by Harness, model, and effort.
        </p>
      </div>
      <div class="flex flex-wrap items-end gap-3">
        <UFormField label="Since" name="since" required>
          <UInput v-model="sinceInput" type="datetime-local" aria-label="Since" class="w-56" />
        </UFormField>
        <UFormField label="Until" name="until">
          <UInput v-model="untilInput" type="datetime-local" aria-label="Until" class="w-56" />
        </UFormField>
        <UButton
          v-if="hasPeriodInput"
          type="button"
          color="neutral"
          variant="ghost"
          size="sm"
          label="Clear"
          @click="clearPeriod"
        />
      </div>
    </div>

    <UAlert
      v-if="period.error"
      color="warning"
      variant="soft"
      icon="i-lucide-calendar-x"
      title="Invalid period"
      :description="period.error"
      role="alert"
    />
    <div v-else-if="!periodReady" class="kitman-empty-ledger" role="status">
      <div>
        <UIcon name="i-lucide-calendar-range" />
        <strong>Choose a period</strong>
        <p>Pick a start time to load the report for {{ agentId }}.</p>
      </div>
    </div>
    <div v-else-if="report.isPending.value" class="space-y-2" aria-label="Loading report" aria-busy="true">
      <USkeleton v-for="skeleton in 3" :key="skeleton" class="h-12" />
    </div>
    <UAlert
      v-else-if="report.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The report is unavailable"
      :description="report.error.value?.message"
      :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => report.refetch() }]"
    />
    <div v-else-if="rows.length === 0" class="kitman-empty-ledger" role="status">
      <div>
        <UIcon name="i-lucide-chart-column" />
        <strong>No matching attempts</strong>
        <p>No attempts with Choice Records matched {{ agentId }} in this period.</p>
      </div>
    </div>
    <div v-else class="kitman-plan-table-wrap">
      <table class="kitman-plan-table" aria-label="Agent performance report">
        <thead>
          <tr>
            <th scope="col">Harness</th>
            <th scope="col">Model</th>
            <th scope="col">Effort</th>
            <th scope="col" title="Reported models that differed from the chosen model">Reported model diffs</th>
            <th scope="col">Attempts</th>
            <th scope="col">Tokens</th>
            <th scope="col">Latency</th>
            <th scope="col">Steps</th>
            <th scope="col">Fallback</th>
            <th scope="col">Attempts to serve</th>
            <th scope="col">Skips</th>
            <th scope="col">Finding fates</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.id">
            <td>{{ row.harness }}</td>
            <td>{{ row.model }}</td>
            <td>{{ row.effort }}</td>
            <td>
              <template v-if="row.attempt === undefined">unknown</template>
              <template v-else-if="row.attempt.reportedModels.length > 0">
                {{ row.attempt.reportedModels.join(', ') }}
              </template>
              <template v-else>—</template>
            </td>
            <td>
              <template v-if="row.attempt">
                <div>{{ formatAgentReportCount(row.attempt.attempts) }}</div>
                <div class="text-xs text-muted">
                  {{ formatAgentReportCount(row.attempt.served) }} served · {{ formatAgentReportCount(row.attempt.failed) }} failed
                </div>
                <div v-if="formatAgentReportCounts(row.attempt.failedByReason).length > 0" class="text-xs text-muted">
                  {{ formatAgentReportCounts(row.attempt.failedByReason).join(', ') }}
                </div>
              </template>
              <template v-else>0</template>
            </td>
            <td>
              <div>{{ formatAgentReportTokens(row.attempt?.tokens) }}</div>
              <div v-if="row.attempt && row.attempt.tokens.reported > 0 && row.attempt.tokens.unknown > 0" class="text-xs text-muted">
                {{ formatAgentReportCount(row.attempt.tokens.unknown) }} unknown
              </div>
            </td>
            <td>
              <div>{{ formatAgentReportLatency(row.attempt?.latency) }}</div>
              <div v-if="row.attempt && row.attempt.latency.reported > 0 && row.attempt.latency.unknown > 0" class="text-xs text-muted">
                {{ formatAgentReportCount(row.attempt.latency.unknown) }} unknown
              </div>
            </td>
            <td>
              <template v-if="row.step">
                <div>{{ formatAgentReportCount(row.step.steps) }}</div>
                <div class="text-xs text-muted">{{ formatAgentReportCount(row.step.servedSteps) }} served</div>
              </template>
              <template v-else>0</template>
            </td>
            <td>
              <div>{{ formatAgentReportFallback(row.step) }}</div>
              <div v-if="row.step && row.step.fallbackUnknownSteps > 0" class="text-xs text-muted">
                {{ formatAgentReportCount(row.step.fallbackUnknownSteps) }} unknown
              </div>
            </td>
            <td>{{ formatAgentReportAttemptsToServe(row.step?.attemptsToServe) }}</td>
            <td>
              <template v-if="formatAgentReportCounts(row.step?.skipsByReason).length > 0">
                {{ formatAgentReportCounts(row.step?.skipsByReason).join(', ') }}
              </template>
              <template v-else>—</template>
            </td>
            <td>
              <template v-if="formatAgentReportCounts(row.attempt?.findingFates).length > 0">
                {{ formatAgentReportCounts(row.attempt?.findingFates).join(', ') }}
              </template>
              <template v-else>—</template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    </section>

    <AgentSignalCharts
      v-if="periodReady"
      :workspace-id="workspaceId"
      :team-id="teamId"
      :agent-id="agentId"
      :since="period.since ?? ''"
      :until="period.until"
    />
  </div>
</template>
