<script setup lang="ts">
import type { RunDrift } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'

const props = defineProps<{ readonly runId: string }>()

const config = useRuntimeConfig()

const driftUrl = (path = '') => `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(props.runId)}/drift${path}`

const driftQuery = useQuery<RunDrift>({
  queryKey: computed(() => ['kitman', 'run', props.runId, 'drift']),
  enabled: useHydratedQueryEnabled(() => props.runId.length > 0),
  queryFn: ({ signal }) => browserFetchJson<RunDrift>('runDrift', driftUrl(), { credentials: 'include', signal })
})

const reports = computed(() => driftQuery.data.value?.reports ?? [])

const unresolved = (report: RunDrift['reports'][number]) => report.status !== 'verified' && report.status !== 'dismissed'

const unchecked = computed(() => (driftQuery.data.value?.boundaries ?? []).filter(boundary => boundary.uncheckedReason !== undefined))

const judgements = computed(() => driftQuery.data.value?.judgements ?? [])

const dismissing = ref('')

const reason = ref('')

const pending = ref(false)

const error = ref('')

async function dismiss(constraintId: string) {
  pending.value = true
  error.value = ''

  try {
    await browserFetchJson<RunDrift>('dismissRunDrift', driftUrl(`/${encodeURIComponent(constraintId)}/dismiss`), {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: reason.value.trim() })
    })

    dismissing.value = ''
    reason.value = ''
    await driftQuery.refetch()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'The report was not dismissed.'
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <section v-if="reports.length || unchecked.length || judgements.length" class="kitman-record-section mt-6" aria-labelledby="run-drift-heading">
    <h2 id="run-drift-heading" class="text-base font-semibold text-highlighted">Drift Reports</h2>
    <ul class="mt-3 space-y-4 text-sm">
      <li v-for="report in reports" :key="report.constraintId">
        <div class="flex flex-wrap items-center gap-2">
          <UBadge :color="unresolved(report) ? (report.severity === 'block' ? 'error' : 'warning') : 'neutral'" variant="subtle" size="sm" :label="report.status" />
          <UBadge color="neutral" variant="outline" size="sm" :label="report.severity" />
          <span class="text-highlighted">{{ report.constraintText }}</span>
          <code class="text-xs text-muted">{{ report.constraintId }} · v{{ report.intentVersion }}</code>
          <UBadge v-if="report.truncated" color="warning" variant="outline" size="sm" label="evidence truncated" />
          <UButton v-if="unresolved(report) && dismissing !== report.constraintId" size="xs" color="neutral" variant="ghost" label="Dismiss" @click="dismissing = report.constraintId" />
        </div>
        <p v-if="report.citedPaths.length" class="mt-1 font-mono text-xs text-muted">{{ report.citedPaths.join(', ') }}</p>
        <form v-if="dismissing === report.constraintId" class="mt-2 flex flex-wrap items-end gap-2" @submit.prevent="dismiss(report.constraintId)">
          <UFormField label="Why is it wrong?" class="min-w-64 flex-1"><UInput v-model="reason" class="w-full" :maxlength="2000" /></UFormField>
          <UButton type="submit" label="Dismiss" variant="soft" :loading="pending" :disabled="!reason.trim()" :title="!reason.trim() ? 'Say why it is wrong first' : undefined" />
          <UButton label="Cancel" color="neutral" variant="ghost" @click="dismissing = ''" />
        </form>
        <ol class="mt-2 space-y-1 border-l border-default pl-3">
          <li v-for="(entry, index) in report.history" :key="index" class="text-muted">
            {{ entry.status }} at v{{ entry.intentVersion }}<template v-if="entry.actor"> by {{ entry.actor.actorId }}</template> · <CommonTimestamp :at="entry.at" /><template v-if="entry.reason">: {{ entry.reason }}</template>
          </li>
        </ol>
      </li>
    </ul>
    <ul v-if="unchecked.length" class="mt-4 space-y-1 text-sm text-muted">
      <li v-for="boundary in unchecked" :key="boundary.stepAttemptId">Unchecked at {{ boundary.stepKey }}: {{ boundary.uncheckedReason }}</li>
    </ul>
    <ol v-if="judgements.length" class="mt-4 space-y-1 text-sm text-muted" aria-label="Judgements">
      <li v-for="(judgement, index) in judgements" :key="judgement.id">
        Judgement {{ index + 1 }}<template v-if="judgement.final"> (final)</template>: {{ judgement.status }}<template v-if="judgement.skipReason">: {{ judgement.skipReason }}</template>
      </li>
    </ol>
    <UAlert v-if="error" class="mt-4" color="error" variant="soft" title="Not dismissed" :description="error" role="alert" />
  </section>
</template>
