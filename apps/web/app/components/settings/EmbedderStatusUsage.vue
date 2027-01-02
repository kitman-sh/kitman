<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TableColumn } from '@nuxt/ui'
import type {
  EmbedderFailedSource,
  EmbedderKindEnumerationState,
  EmbedderSourceStatusCount,
  WorkspaceEmbedderInstanceStatus,
  WorkspaceEmbedderUsageRow
} from '@kitman/core'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import {
  retryWorkspaceEmbedderAtom,
  workspaceEmbedderFailedAtom,
  workspaceEmbedderStatusAtom,
  workspaceEmbedderUsageAtom
} from '~/utils/workspace-embedder'

const props = defineProps<{ workspaceId: string }>()

const registry = injectRegistry()

const since = ref('')

const statusAtom = useAtomValue(() => workspaceEmbedderStatusAtom(props.workspaceId))

const failedAtom = useAtomValue(() => workspaceEmbedderFailedAtom(props.workspaceId))

const usageAtom = useAtomValue(() => workspaceEmbedderUsageAtom(props.workspaceId, since.value))

const retryEmbedder = useAtomSet(() => retryWorkspaceEmbedderAtom, { mode: 'promiseExit' })

const statusView = computed(() => readView(statusAtom.value))

const failedView = computed(() => readView(failedAtom.value))

const usageView = computed(() => readView(usageAtom.value))

const statusData = computed(() => readValue(statusView.value))

const failedData = computed(() => readValue(failedView.value))

const usageData = computed(() => readValue(usageView.value))

const retryingKey = ref<string | null>(null)

const retryNotice = ref<string | null>(null)

const retryError = ref<string | null>(null)

const reloadStatus = () => registry.refresh(workspaceEmbedderStatusAtom(props.workspaceId))

const reloadFailed = () => registry.refresh(workspaceEmbedderFailedAtom(props.workspaceId))

const reloadUsage = () => registry.refresh(workspaceEmbedderUsageAtom(props.workspaceId, since.value))

const formatRetrySummary = (result: { readonly requeued: number; readonly removed: number; readonly skipped: number }) => {
  const parts = [`Re-queued ${formatCount(result.requeued)}`, `removed ${formatCount(result.removed)}`]

  if (result.skipped > 0) parts.push(`skipped ${formatCount(result.skipped)}`)

  return `${parts.join(', ')}.`
}

const runRetry = async (source?: Pick<EmbedderFailedSource, 'sourceType' | 'sourceId'>) => {
  const key = source === undefined ? '__all__' : `${source.sourceType}:${source.sourceId}`

  retryingKey.value = key
  retryNotice.value = null
  retryError.value = null

  try {
    const exit = await retryEmbedder({
      workspaceId: props.workspaceId,
      request: source === undefined ? {} : { source: { sourceType: source.sourceType, sourceId: source.sourceId } }
    })

    if (Exit.isFailure(exit)) {
      retryError.value = failureMessage(exit.cause)

      return
    }

    retryNotice.value = formatRetrySummary(exit.value)
    reloadFailed()
    reloadStatus()
  } finally {
    retryingKey.value = null
  }
}

const instances = computed<WorkspaceEmbedderInstanceStatus[]>(() => {
  const data = statusData.value

  if (data === undefined) return []

  const list: WorkspaceEmbedderInstanceStatus[] = []

  if (data.active !== null) list.push(data.active)

  if (data.backfilling !== null) list.push(data.backfilling)

  return list
})

const kindColumns: TableColumn<EmbedderSourceStatusCount>[] = [
  { accessorKey: 'sourceType', header: 'Source kind' },
  { accessorKey: 'pending', header: 'Pending' },
  { accessorKey: 'active', header: 'Active' },
  { accessorKey: 'stale', header: 'Stale' },
  { accessorKey: 'failed', header: 'Failed' },
  { accessorKey: 'total', header: 'Total' }
]

const usageColumns: TableColumn<WorkspaceEmbedderUsageRow>[] = [
  { accessorKey: 'day', header: 'Day' },
  { accessorKey: 'purpose', header: 'Purpose' },
  { accessorKey: 'inputTokens', header: 'Input tokens' },
  { accessorKey: 'requests', header: 'Requests' },
  { accessorKey: 'unreportedRequests', header: 'Unreported' },
  { accessorKey: 'cost', header: 'Cost' }
]

const enumerationColor = (state: EmbedderKindEnumerationState) => {
  if (state === 'completed') return 'success'

  if (state === 'in_progress') return 'info'

  return 'neutral'
}

const formatCount = (value: number) => value.toLocaleString('en-US')

const runnerBadgeLabel = (online: boolean, count: number) =>
  online ? `${count} Runner${count === 1 ? '' : 's'} online` : 'no Runner online'
</script>

<template>
  <section id="embedding-status" class="kitman-settings-section" aria-labelledby="embedding-status-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="embedding-status-heading">Embedding status &amp; usage</h2>
        <p>
          Counts include only sources owned by the Workspace or Teams you can read. Private Teams you are not a member
          of contribute zero to every count.
        </p>
      </div>
      <UBadge
        v-if="statusData !== undefined"
        :color="statusData.runnerOnline ? 'success' : 'warning'"
        variant="subtle"
        :label="runnerBadgeLabel(statusData.runnerOnline, statusData.onlineRunnerCount)"
      />
    </div>

    <p v-if="statusView.state === 'loading'" class="text-sm text-muted" role="status">
      Reading embedding status…
    </p>
    <UAlert
      v-else-if="statusView.state === 'failed' || statusView.state === 'stale'"
      :color="statusView.state === 'failed' ? 'error' : 'warning'"
      variant="soft"
      icon="i-lucide-circle-alert"
      :title="
        statusView.state === 'failed'
          ? 'Embedding status could not be read'
          : 'Embedding status could not be read again'
      "
      :description="statusView.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reloadStatus }]"
      role="alert"
    />

    <template v-if="statusData !== undefined">
      <p v-if="instances.length === 0" class="text-sm text-muted">
        No active or backfilling Embedder is configured for this Workspace.
      </p>

      <div
        v-for="instance in instances"
        :key="instance.embedderId"
        class="rounded-md border border-default p-4 space-y-4 text-sm"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 class="font-medium text-highlighted">
              {{ instance.state === 'active' ? 'Active Embedder' : 'Backfilling Embedder' }}:
              {{ instance.model }}
            </h3>
            <p class="text-xs text-muted">
              {{ instance.revision }} · {{ instance.dimensions }} dimensions
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <UBadge color="neutral" variant="subtle" :label="instance.state" />
            <UBadge
              :color="instance.runnerOnline ? 'success' : 'warning'"
              variant="subtle"
              :label="runnerBadgeLabel(instance.runnerOnline, instance.onlineRunnerCount)"
            />
          </div>
        </div>

        <dl class="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <div class="rounded border border-default p-2">
            <dt class="text-xs text-muted">Pending</dt>
            <dd class="font-medium text-highlighted">{{ formatCount(instance.counts.pending) }}</dd>
          </div>
          <div class="rounded border border-default p-2">
            <dt class="text-xs text-muted">Active</dt>
            <dd class="font-medium text-highlighted">{{ formatCount(instance.counts.active) }}</dd>
          </div>
          <div class="rounded border border-default p-2">
            <dt class="text-xs text-muted">Stale</dt>
            <dd class="font-medium text-highlighted">{{ formatCount(instance.counts.stale) }}</dd>
          </div>
          <div class="rounded border border-default p-2">
            <dt class="text-xs text-muted">Failed</dt>
            <dd class="font-medium text-highlighted">{{ formatCount(instance.counts.failed) }}</dd>
          </div>
          <div class="rounded border border-default p-2">
            <dt class="text-xs text-muted">Total</dt>
            <dd class="font-medium text-highlighted">{{ formatCount(instance.counts.total) }}</dd>
          </div>
        </dl>

        <div class="space-y-2">
          <h4 class="font-medium text-highlighted">Counts by source kind</h4>
          <UTable v-if="instance.byKind.length > 0" :data="[...instance.byKind]" :columns="kindColumns" />
          <p v-else class="text-muted">No authorized sources queued for this Embedder.</p>
        </div>

        <div class="space-y-2">
          <h4 class="font-medium text-highlighted">Enumeration progress</h4>
          <p v-if="instance.enumerations.length === 0" class="text-muted">No enumeration records yet.</p>
          <ul v-else class="space-y-1 text-muted">
            <li v-for="entry in instance.enumerations" :key="entry.kind" class="flex flex-wrap items-center gap-2">
              <span class="font-medium text-highlighted">{{ entry.kind }}</span>
              <UBadge :color="enumerationColor(entry.status)" variant="subtle" size="xs" :label="entry.status" />
              <span v-if="entry.completedAt !== null" class="text-xs text-muted">{{ entry.completedAt }}</span>
            </li>
          </ul>
        </div>
      </div>
    </template>

    <div class="space-y-3 pt-2" aria-labelledby="embedding-failed-heading">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 id="embedding-failed-heading" class="text-sm font-medium text-highlighted">Failed sources</h3>
          <p class="text-xs text-muted">
            Lists only failed sources you may read. Retrying removes sources that are no longer eligible and re-queues
            the rest.
          </p>
        </div>
        <UButton
          v-if="failedData?.canRetryAll"
          color="neutral"
          variant="outline"
          size="xs"
          icon="i-lucide-rotate-cw"
          label="Retry all failed"
          :loading="retryingKey === '__all__'"
          :disabled="retryingKey !== null"
          :title="retryingKey !== null && retryingKey !== '__all__' ? 'Wait for the other retry to finish' : undefined"
          @click="runRetry()"
        />
      </div>

      <UAlert
        v-if="retryNotice !== null"
        color="success"
        variant="soft"
        icon="i-lucide-circle-check"
        :title="retryNotice"
        role="status"
      />
      <UAlert
        v-if="retryError !== null"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="Retry failed"
        :description="retryError"
        role="alert"
      />

      <p v-if="failedView.state === 'loading'" class="text-sm text-muted" role="status">
        Reading failed sources…
      </p>
      <UAlert
        v-else-if="failedView.state === 'failed' || failedView.state === 'stale'"
        :color="failedView.state === 'failed' ? 'error' : 'warning'"
        variant="soft"
        icon="i-lucide-circle-alert"
        :title="
          failedView.state === 'failed'
            ? 'Failed sources could not be read'
            : 'Failed sources could not be read again'
        "
        :description="failedView.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reloadFailed }]"
        role="alert"
      />

      <template v-if="failedData !== undefined">
        <p v-if="failedData.byKind.length === 0" class="text-sm text-muted">
          No readable failed embedding sources.
        </p>
        <div
          v-for="group in failedData.byKind"
          :key="group.kind"
          class="rounded-md border border-default p-3 space-y-2 text-sm"
        >
          <h4 class="font-medium text-highlighted">
            {{ group.kind }} ({{ formatCount(group.sources.length) }})
          </h4>
          <ul class="divide-y divide-default">
            <li
              v-for="source in group.sources"
              :key="`${source.embedderId}:${source.sourceType}:${source.sourceId}`"
              class="flex flex-wrap items-start justify-between gap-3 py-2 first:pt-0 last:pb-0"
            >
              <div class="min-w-0 space-y-0.5">
                <div class="flex flex-wrap items-center gap-2">
                  <NuxtLink :to="source.link" class="font-medium text-highlighted hover:underline">
                    {{ source.title }}
                  </NuxtLink>
                  <UBadge color="neutral" variant="subtle" size="xs" :label="source.embedderState" />
                  <span class="text-xs text-muted">{{ source.sourceType }}:{{ source.sourceId }}</span>
                </div>
                <p class="text-xs text-error">
                  {{ source.error ?? 'Unknown error' }}
                </p>
              </div>
              <UButton
                color="neutral"
                variant="outline"
                size="xs"
                icon="i-lucide-rotate-cw"
                label="Retry"
                :loading="retryingKey === `${source.sourceType}:${source.sourceId}`"
                :disabled="retryingKey !== null"
                :title="
                  retryingKey !== null && retryingKey !== `${source.sourceType}:${source.sourceId}`
                    ? 'Wait for the other retry to finish'
                    : undefined
                "
                @click="runRetry(source)"
              />
            </li>
          </ul>
        </div>
      </template>
    </div>

    <div class="space-y-3 pt-2">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 class="text-sm font-medium text-highlighted">Daily token usage</h3>
          <p class="text-xs text-muted">Cost is reported as unknown until model pricing is available.</p>
        </div>
        <label class="flex items-center gap-2 text-xs text-muted">
          <span>Since</span>
          <input
            v-model="since"
            type="date"
            class="rounded-md border border-default bg-default px-2 py-1 text-sm text-default"
            aria-label="Filter embedding usage since date"
          />
        </label>
      </div>

      <p v-if="usageView.state === 'loading'" class="text-sm text-muted" role="status">
        Reading embedding usage…
      </p>
      <UAlert
        v-else-if="usageView.state === 'failed' || usageView.state === 'stale'"
        :color="usageView.state === 'failed' ? 'error' : 'warning'"
        variant="soft"
        icon="i-lucide-circle-alert"
        :title="
          usageView.state === 'failed'
            ? 'Embedding usage could not be read'
            : 'Embedding usage could not be read again'
        "
        :description="usageView.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reloadUsage }]"
        role="alert"
      />

      <template v-if="usageData !== undefined">
        <UTable v-if="usageData.rows.length > 0" :data="[...usageData.rows]" :columns="usageColumns">
          <template #inputTokens-cell="{ row }">
            {{ formatCount(row.original.inputTokens) }}
          </template>
          <template #requests-cell="{ row }">
            {{ formatCount(row.original.requests) }}
          </template>
          <template #unreportedRequests-cell="{ row }">
            {{ formatCount(row.original.unreportedRequests) }}
          </template>
          <template #cost-cell="{ row }">
            <UBadge color="neutral" variant="subtle" size="xs" :label="row.original.cost" />
          </template>
        </UTable>
        <p v-else class="text-sm text-muted">No embedding usage recorded for this range.</p>

        <dl class="flex flex-wrap gap-4 text-xs text-muted">
          <div>
            <dt class="inline font-medium text-highlighted">Total tokens: </dt>
            <dd class="inline">{{ formatCount(usageData.totals.inputTokens) }}</dd>
          </div>
          <div>
            <dt class="inline font-medium text-highlighted">Total requests: </dt>
            <dd class="inline">{{ formatCount(usageData.totals.requests) }}</dd>
          </div>
          <div>
            <dt class="inline font-medium text-highlighted">Unreported: </dt>
            <dd class="inline">{{ formatCount(usageData.totals.unreportedRequests) }}</dd>
          </div>
          <div>
            <dt class="inline font-medium text-highlighted">Cost: </dt>
            <dd class="inline">{{ usageData.totals.cost }}</dd>
          </div>
        </dl>
      </template>
    </div>
  </section>
</template>
