<script setup lang="ts">
import type { QuotaBucketView } from '@kitman/core'
import {
  formatQuotaWindowDuration,
  QuotaAccountIdentityUnavailable,
  QuotaAccountLabel
} from '@kitman/core/browser'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { harnessName } from '~~/shared/types/runner-access'

const workspaceId = useSelectedWorkspaceId()

const quota = useQuotaViewQuery(workspaceId)

const items = computed(() => quota.data.value?.items ?? [])

const bucketLabel = (item: QuotaBucketView) => (item.model === null ? 'Harness-wide' : item.model)

const holdText = (item: QuotaBucketView) =>
  item.currentHold === null
    ? 'None'
    : `${item.currentHold.reason.replaceAll('_', ' ')} until ${formatKitmanDate(item.currentHold.until)}`

const estimatedWindowText = (item: QuotaBucketView) =>
  item.estimatedWindow === null
    ? null
    : `${formatQuotaWindowDuration(item.estimatedWindow.lengthMs)} ${item.estimatedWindow.label}`

const formatTokens = (value: number) => value.toLocaleString('en-US')

const priceText = (item: QuotaBucketView) => {
  const usage = item.usageSinceLastReset

  if (usage === null) return '—'

  if (usage.priceUsd === null) {
    return usage.unpricedAttempts > 0 ? `unknown (${usage.unpricedAttempts} unpriced)` : '—'
  }

  const formatted = `$${usage.priceUsd.toFixed(4)}`

  return usage.unpricedAttempts > 0 ? `${formatted} (${usage.unpricedAttempts} unpriced)` : formatted
}
</script>

<template>
  <section class="space-y-3" aria-labelledby="runners-quota-heading">
    <div>
      <h2 id="runners-quota-heading" class="text-lg font-semibold">Quota</h2>
      <p class="max-w-prose text-sm text-muted">
        Shown {{ QuotaAccountLabel }} because no Harness reports an account identity yet (account identity:
        {{ QuotaAccountIdentityUnavailable }}). Window lengths are the median gap between successive distinct reported
        resets.
      </p>
    </div>

    <div v-if="quota.isPending.value" class="space-y-2" aria-label="Loading quota" aria-busy="true">
      <USkeleton v-for="item in 2" :key="item" class="h-10" />
    </div>
    <UAlert
      v-else-if="quota.isError.value"
      color="error"
      variant="soft"
      title="Quota failed to load"
      :description="quota.error.value?.message"
    >
      <template #actions>
        <UButton label="Retry" color="error" variant="outline" @click="quota.refetch()" />
      </template>
    </UAlert>
    <div v-else-if="items.length === 0" class="kitman-empty-ledger" role="status">
      <div>
        <UIcon name="i-lucide-gauge" />
        <strong>No quota holds or resets recorded</strong>
        <p>Reset events appear once a Harness reports its own quota reset time.</p>
      </div>
    </div>
    <div v-else class="kitman-plan-table-wrap">
      <table class="kitman-plan-table">
        <caption class="sr-only">
          Quota holds, reported resets, estimated windows, and readable usage since last reset, per Runner and bucket
        </caption>
        <thead>
          <tr>
            <th scope="col">Runner</th>
            <th scope="col">Bucket</th>
            <th scope="col">Current hold</th>
            <th scope="col">Last resets</th>
            <th scope="col">Estimated window</th>
            <th scope="col">Usage since last reset</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in items" :key="`${item.runnerId}:${item.harness}:${item.model ?? ''}`">
            <th scope="row">
              <span>{{ item.runnerName }}</span>
              <span class="kitman-plan-sub">{{ item.account.label }} · account {{ item.account.identity }}</span>
            </th>
            <td>
              <span>{{ harnessName(item.harness) }}</span>
              <span class="kitman-plan-sub">{{ bucketLabel(item) }}</span>
            </td>
            <td>{{ holdText(item) }}</td>
            <td>
              <template v-if="item.recentResets.length > 0">
                <span v-for="event in item.recentResets.slice(0, 3)" :key="event.id" class="block">
                  {{ formatKitmanDate(event.reportedResetAt) }}
                </span>
              </template>
              <span v-else class="text-muted">None</span>
            </td>
            <td>
              <UBadge v-if="estimatedWindowText(item)" color="neutral" variant="subtle" :label="estimatedWindowText(item)!" />
              <span v-else class="text-muted">—</span>
            </td>
            <td>
              <template v-if="item.usageSinceLastReset !== null">
                <span class="block">{{ formatTokens(item.usageSinceLastReset.totalTokens) }} tokens</span>
                <span class="kitman-plan-sub">price.usd: {{ priceText(item) }}</span>
              </template>
              <span v-else class="text-muted">—</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
