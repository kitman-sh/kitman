<script setup lang="ts">
import type { Budget, BudgetList } from '@kitman/core'
import BudgetEditorModal from '~/components/loops/BudgetEditorModal.vue'
import BudgetHistoryModal from '~/components/loops/BudgetHistoryModal.vue'
import { agentMarks } from '~/utils/agent-catalog'
import { kitmanRequest } from '~/utils/browser-request'
import {
  budgetCompletenessLabel,
  budgetErrorMessage,
  budgetMatchLabel,
  budgetPeriodLabel,
  budgetScopeLabel,
  formatBudgetShare,
  formatBudgetUsd,
  isBudgetEditableInOwner,
  type BudgetHistoryTarget
} from '~/utils/budgets'
import { isWorkspaceAdmin } from '~~/shared/types/settings'

const props = defineProps<{
  workspaceId: string
  teamId: string
  teamName?: string | undefined
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const queryClient = useQueryClient()

const authSession = useAuthSessionQuery(computed(() => props.workspaceId))

/**
 * Edit permissions match the API (`apps/api/src/routes/budgets.ts`):
 * - Workspace budgets require Workspace owner or admin.
 * - Team budgets require Team content access (any member who can open the Team).
 */
const canEdit = computed(() =>
  props.teamId ? authSession.data.value?.workspaceRole !== undefined : isWorkspaceAdmin(authSession.data.value)
)

const ownerLabel = computed(() =>
  props.teamId ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'
)

const scopeDescription = computed(() =>
  props.teamId
    ? `Budgets effective for ${ownerLabel.value}. Team budgets shadow Workspace budgets of the same name. Budgets expose budget.<name>.* Facts for Agent Rules and never stop work.`
    : 'Workspace budgets over calendar UTC periods. Teams can shadow any budget name with a Team budget. Budgets expose budget.<name>.* Facts for Agent Rules.'
)

const budgetsQuery = useQuery<BudgetList>({
  queryKey: computed(() => ['kitman', 'budgets', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listBudgets',
      createKitmanClient(apiBaseUrl).listBudgets(props.workspaceId, props.teamId ? { teamId: props.teamId } : {}),
      signal
    )
})

const items = computed(() => budgetsQuery.data.value?.items ?? [])

const marks = computed(() => agentMarks(items.value.map(budget => budget.name)))

const editorOpen = ref(false)

const editingBudget = shallowRef<Budget | undefined>(undefined)

const editorInvoker = shallowRef<HTMLElement>()

const historyOpen = ref(false)

const historyTarget = shallowRef<BudgetHistoryTarget | undefined>(undefined)

const historyInvoker = shallowRef<HTMLElement>()

const deletingName = ref('')

const savedNotice = ref('')

const actionError = ref('')

const targetEpoch = ref(0)

watch(
  () => [props.workspaceId, props.teamId],
  () => {
    targetEpoch.value += 1
    deletingName.value = ''
    savedNotice.value = ''
    actionError.value = ''
    editorOpen.value = false
    editingBudget.value = undefined
    historyOpen.value = false
    historyTarget.value = undefined
  }
)

const openCreate = (event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editingBudget.value = undefined
  savedNotice.value = ''
  actionError.value = ''
  editorOpen.value = true
}

const openEdit = (budget: Budget, event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editingBudget.value = budget
  savedNotice.value = ''
  actionError.value = ''
  editorOpen.value = true
}

const openHistory = (budget: Budget, event: MouseEvent) => {
  historyInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  historyTarget.value = {
    name: budget.name,
    ownerTeamId: budget.owner.teamId ?? '',
    ownerLabel: budget.owner.teamId ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'
  }
  historyOpen.value = true
}

const removeBudget = async (budget: Budget) => {
  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const targetOwnerLabel = ownerLabel.value
  const deleteEpoch = targetEpoch.value

  const isSameScope = () =>
    props.workspaceId === targetWorkspaceId && props.teamId === targetTeamId && targetEpoch.value === deleteEpoch

  deletingName.value = budget.name
  actionError.value = ''
  savedNotice.value = ''

  try {
    await kitmanRequest(
      'deleteBudget',
      createKitmanClient(apiBaseUrl).deleteBudget(
        targetWorkspaceId,
        budget.name,
        targetTeamId ? { teamId: targetTeamId } : {}
      )
    )

    if (isSameScope()) {
      savedNotice.value = `Deleted budget ${budget.name} (${targetOwnerLabel}).`
    }

    await queryClient.invalidateQueries({
      queryKey: targetTeamId ? ['kitman', 'budgets', targetWorkspaceId, targetTeamId] : ['kitman', 'budgets', targetWorkspaceId]
    })
  } catch (error) {
    if (isSameScope()) {
      actionError.value = budgetErrorMessage(error, `Could not delete budget ${budget.name}.`)
    }
  } finally {
    if (isSameScope()) deletingName.value = ''
  }
}

const onSaved = async (result: { readonly budget: Budget; readonly workspaceId: string; readonly teamId: string }) => {
  if (result.workspaceId === props.workspaceId && result.teamId === props.teamId) {
    savedNotice.value = `Saved budget ${result.budget.name} (${ownerLabel.value}).`
  }

  await queryClient.invalidateQueries({ queryKey: ['kitman', 'budgets', result.workspaceId] })
}

const restoreEditorFocus = () => {
  nextTick(() => editorInvoker.value?.focus())
}

const restoreHistoryFocus = () => {
  nextTick(() => historyInvoker.value?.focus())
}

const progressWidth = (share: number | undefined): string => {
  if (share === undefined || !Number.isFinite(share) || share <= 0) return '0%'

  return `${Math.min(100, share * 100).toFixed(1)}%`
}
</script>

<template>
  <section class="space-y-6" aria-label="Budgets">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p class="text-sm text-muted">{{ scopeDescription }}</p>
      <UButton v-if="canEdit" icon="i-lucide-plus" label="New budget" @click="openCreate" />
    </div>

    <UAlert
      v-if="savedNotice && !editorOpen"
      color="success"
      variant="soft"
      icon="i-lucide-circle-check"
      :title="savedNotice"
      close
      role="status"
      @update:open="savedNotice = ''"
    />

    <UAlert
      v-if="actionError"
      color="error"
      variant="soft"
      icon="i-lucide-shield-alert"
      :title="actionError"
      close
      role="alert"
      @update:open="actionError = ''"
    />

    <UAlert
      v-if="budgetsQuery.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-shield-alert"
      title="Budgets failed to load"
      :description="budgetsQuery.error.value?.message"
      role="alert"
      :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => budgetsQuery.refetch() }]"
    />

    <div
      v-else-if="budgetsQuery.isPending.value"
      class="space-y-2"
      aria-label="Loading budgets"
      aria-busy="true"
    >
      <USkeleton v-for="index in 3" :key="index" class="h-24" />
    </div>

    <div v-else-if="items.length === 0" class="kitman-empty-ledger" role="status">
      <div>
        <UIcon name="i-lucide-wallet" />
        <strong>No budgets yet</strong>
        <p>Create a budget to expose budget.&lt;name&gt;.* Facts that Agent Rules can route on.</p>
      </div>
    </div>

    <div v-else class="kitman-resource-ledger">
      <article
        v-for="budget in items"
        :key="budget.id"
        class="kitman-resource-row"
        :data-budget-name="budget.name"
      >
        <span class="kitman-resource-mark" aria-hidden="true">{{ marks.get(budget.name) }}</span>
        <div class="kitman-resource-copy">
          <div class="flex flex-wrap items-center gap-2">
            <h3 class="kitman-resource-title m-0">{{ budget.name }}</h3>
            <UBadge :color="budget.owner.teamId ? 'primary' : 'neutral'" variant="subtle" size="xs">
              {{ budgetScopeLabel(budget) }}
            </UBadge>
            <UBadge color="neutral" variant="outline" size="xs">
              {{ budgetPeriodLabel(budget.period) }}
            </UBadge>
            <UBadge
              v-if="budget.status"
              :color="budget.status.complete ? 'success' : 'warning'"
              variant="subtle"
              size="xs"
            >
              {{ budgetCompletenessLabel(budget.status) }}
            </UBadge>
            <span class="text-xs text-muted">r{{ budget.revision }}</span>
          </div>

          <div class="kitman-resource-facts mt-2">
            <span class="kitman-resource-fact">
              Amount <strong>{{ formatBudgetUsd(budget.amountUsd) }}</strong>
            </span>
            <span class="kitman-resource-fact" data-budget-field="spent">
              Spent <strong>{{ formatBudgetUsd(budget.status?.spentUsd) }}</strong>
              <span v-if="budget.status" class="text-xs text-muted ml-1">
                ({{ formatBudgetShare(budget.status.spentShare) }})
              </span>
            </span>
            <span class="kitman-resource-fact" data-budget-field="remaining">
              Remaining
              <strong :class="budget.status && budget.status.remainingUsd < 0 ? 'text-error' : undefined">
                {{ formatBudgetUsd(budget.status?.remainingUsd) }}
              </strong>
              <span v-if="budget.status && !budget.status.complete" class="text-xs text-warning ml-1">
                upper bound
              </span>
            </span>
            <span class="kitman-resource-fact">
              Match <strong>{{ budgetMatchLabel(budget.match) }}</strong>
            </span>
          </div>

          <div
            v-if="budget.status"
            class="mt-2 h-1.5 w-full max-w-md overflow-hidden rounded-full bg-elevated"
            aria-hidden="true"
          >
            <div
              class="h-full rounded-full transition-all"
              :class="budget.status.spentShare > 1 ? 'bg-error' : !budget.status.complete ? 'bg-warning' : 'bg-primary'"
              :style="{ width: progressWidth(budget.status.spentShare) }"
            />
          </div>
        </div>

        <div class="kitman-resource-actions">
          <UButton
            v-if="canEdit && isBudgetEditableInOwner(budget, teamId)"
            icon="i-lucide-pencil"
            label="Edit"
            size="xs"
            color="neutral"
            variant="outline"
            @click="openEdit(budget, $event)"
          />
          <UButton
            icon="i-lucide-history"
            label="History"
            size="xs"
            color="neutral"
            variant="ghost"
            @click="openHistory(budget, $event)"
          />
          <UButton
            v-if="canEdit && isBudgetEditableInOwner(budget, teamId)"
            icon="i-lucide-trash-2"
            label="Delete"
            size="xs"
            color="error"
            variant="ghost"
            :loading="deletingName === budget.name"
            :disabled="deletingName.length > 0 && deletingName !== budget.name"
            :title="deletingName.length > 0 && deletingName !== budget.name ? 'Another budget is being deleted.' : undefined"
            @click="removeBudget(budget)"
          />
        </div>
      </article>
    </div>

    <BudgetEditorModal
      v-model:open="editorOpen"
      :workspace-id="workspaceId"
      :team-id="teamId"
      :team-name="teamName"
      :budget="editingBudget"
      @saved="onSaved"
      @after-leave="restoreEditorFocus"
    />

    <BudgetHistoryModal
      v-model:open="historyOpen"
      :workspace-id="workspaceId"
      :target="historyTarget"
      @after-leave="restoreHistoryFocus"
    />
  </section>
</template>
