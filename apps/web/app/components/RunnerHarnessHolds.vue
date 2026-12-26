<script setup lang="ts">
import type { Runner, RunnerHarnessHoldEntry } from '@kitman/core'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { harnessName } from '~~/shared/types/runner-access'

const props = defineProps<{ readonly runner: Runner; readonly canClear: boolean }>()

const holds = useRunnerHarnessHoldsQuery(computed(() => props.runner.id))

const { clearHarnessHold } = useRunnerOperationsMutations({ workspaceId: useSelectedWorkspaceId() })

const reasons = {
  out_of_quota: 'Its usage or quota is spent',
  rate_limited: 'Its provider is rate limiting it',
  login_refused: 'It is not logged in, or its login was refused',
  failed_to_start: 'It failed to start'
} satisfies Record<RunnerHarnessHoldEntry['reason'], string>

const items = computed(() => holds.data.value?.items ?? [])

const harnesses = computed(() => [...new Set(items.value.map(hold => hold.harness))])

const heldUntil = (hold: RunnerHarnessHoldEntry) =>
  `${hold.quotaResetsAt === undefined ? 'Retried after' : 'Resets at'} ${formatKitmanDate(hold.until)}`

const status = ref('')

watch(
  () => props.runner.id,
  () => {
    status.value = ''
    clearHarnessHold.reset()
  }
)

async function clear(harness: string) {
  status.value = ''
  const runnerId = props.runner.id

  try {
    await clearHarnessHold.mutateAsync({ runnerId, harness })

    if (props.runner.id === runnerId) status.value = `${harnessName(harness)} takes Steps on ${props.runner.name} again.`
  } catch {
    // clearHarnessHold.error shows why.
  }
}
</script>

<template>
  <div v-if="items.length > 0 || status || clearHarnessHold.error.value" class="mt-3 space-y-2 text-sm">
    <UAlert
      v-if="items.length > 0"
      color="warning"
      variant="soft"
      icon="i-lucide-pause-circle"
      title="Held Harnesses"
    >
      <template #description>
        <div class="flex flex-col gap-2">
          <p>Kitman launches no Step on these here until the hold ends; such Steps go to their Agent's next choice.</p>
          <ul class="space-y-1">
            <li v-for="hold in items" :key="`${hold.harness}:${hold.model}`">
              <strong>{{ harnessName(hold.harness) }}</strong><span v-if="hold.model"> ({{ hold.model }})</span>:
              {{ reasons[hold.reason] }}. {{ heldUntil(hold) }}.
            </li>
          </ul>
          <div v-if="canClear" class="flex flex-wrap gap-2">
            <UButton
              v-for="harness in harnesses"
              :key="harness"
              :label="`Clear ${harnessName(harness)}`"
              :loading="clearHarnessHold.isPending.value && clearHarnessHold.variables.value?.harness === harness"
              color="neutral"
              variant="outline"
              size="xs"
              icon="i-lucide-play"
              @click="clear(harness)"
            />
          </div>
          <p v-else class="text-muted">Once it is logged in again, the Runner's owner or a Workspace admin can clear its hold.</p>
        </div>
      </template>
    </UAlert>
    <p v-if="clearHarnessHold.error.value" role="alert" class="text-error">
      The hold could not be cleared: {{ clearHarnessHold.error.value.message }}
    </p>
    <RunnerSavedStatus v-else-if="status" :text="status" />
  </div>
</template>
