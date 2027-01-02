<script setup lang="ts">
import type { BudgetHistory } from '@kitman/core'
import { kitmanRequest } from '~/utils/browser-request'
import {
  budgetMatchLabel,
  budgetPeriodLabel,
  formatBudgetUsd,
  sortBudgetRevisionsNewestFirst,
  type BudgetHistoryTarget
} from '~/utils/budgets'

const props = defineProps<{
  workspaceId: string
  target?: BudgetHistoryTarget | undefined
}>()

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const budgetName = computed(() => props.target?.name ?? '')

const ownerTeamId = computed(() => props.target?.ownerTeamId ?? '')

const ownerLabel = computed(() => props.target?.ownerLabel ?? 'the Workspace')

const historyQuery = useQuery<BudgetHistory>({
  queryKey: computed(() => ['kitman', 'budgets', 'history', props.workspaceId, ownerTeamId.value, budgetName.value]),
  enabled: useHydratedQueryEnabled(() => open.value && Boolean(props.workspaceId) && Boolean(budgetName.value)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'budgetHistory',
      createKitmanClient(apiBaseUrl).budgetHistory(
        props.workspaceId,
        budgetName.value,
        ownerTeamId.value ? { teamId: ownerTeamId.value } : {}
      ),
      signal
    )
})

const revisions = computed(() => sortBudgetRevisionsNewestFirst(historyQuery.data.value?.items ?? []))
</script>

<template>
  <UModal
    v-model:open="open"
    :title="budgetName ? `${budgetName} budget history` : 'Budget history'"
    :description="`Immutable revisions for ${ownerLabel}.`"
    :ui="{ content: 'w-full sm:max-w-2xl', footer: 'justify-end' }"
    @after:leave="emit('afterLeave')"
  >
    <template #body>
      <div class="space-y-4">
        <UAlert
          v-if="historyQuery.isError.value"
          color="error"
          variant="soft"
          icon="i-lucide-shield-alert"
          title="Budget history failed to load"
          :description="historyQuery.error.value?.message"
          role="alert"
          :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => historyQuery.refetch() }]"
        />

        <div
          v-else-if="historyQuery.isPending.value"
          class="space-y-2"
          aria-label="Loading budget history"
          aria-busy="true"
        >
          <USkeleton v-for="index in 3" :key="index" class="h-16" />
        </div>

        <div v-else-if="revisions.length === 0" class="text-sm text-muted" role="status">
          No revisions recorded yet for this Budget.
        </div>

        <ol v-else class="divide-y divide-default border-y border-default" aria-label="Budget revisions">
          <li
            v-for="item in revisions"
            :key="item.id"
            class="space-y-1.5 py-3"
            :data-budget-revision="item.revision"
          >
            <div class="flex flex-wrap items-center gap-2">
              <strong class="text-sm font-semibold">r{{ item.revision }}</strong>
              <UBadge
                :color="item.action === 'deleted' ? 'error' : item.action === 'created' ? 'success' : 'info'"
                variant="subtle"
                size="xs"
              >
                {{ item.action }}
              </UBadge>
              <span class="text-xs text-muted">{{ budgetPeriodLabel(item.period) }}</span>
              <span class="text-xs text-muted"><CommonTimestamp :at="item.createdAt" /></span>
            </div>
            <div class="kitman-resource-facts">
              <span class="kitman-resource-fact">
                Amount <strong>{{ formatBudgetUsd(item.amountUsd) }}</strong>
              </span>
              <span class="kitman-resource-fact">
                Match <strong>{{ budgetMatchLabel(item.match) }}</strong>
              </span>
            </div>
          </li>
        </ol>
      </div>
    </template>

    <template #footer="{ close }">
      <UButton label="Close" color="neutral" variant="outline" @click="close" />
    </template>
  </UModal>
</template>
