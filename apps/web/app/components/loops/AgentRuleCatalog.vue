<script setup lang="ts">
import type {
  AgentRule,
  AgentRuleList,
  ClassifierList,
  ModelProfileList,
  ProgramAgentList,
  ProgramLoopList
} from '@kitman/core'
import AgentRuleEditorModal from '~/components/loops/AgentRuleEditorModal.vue'
import AgentRuleHistoryModal from '~/components/loops/AgentRuleHistoryModal.vue'
import {
  agentRuleErrorMessage,
  formatRuleFlagBadge,
  formatRuleFlagReason,
  formatRuleMatchSummary,
  formatRuleSetFacts,
  moveRuleId,
  ruleOrderChanged
} from '~/utils/agent-rules'
import { browserFetchJson, kitmanRequest } from '~/utils/browser-request'
import { programCatalogPath } from '~/utils/program-catalog'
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
 * Edit permissions match the API (ADR-0076):
 * - Workspace rules require Workspace owner or admin.
 * - Team rules require Team content access (any member who can open the Team).
 */
const canEdit = computed(() =>
  props.teamId ? authSession.data.value?.workspaceRole !== undefined : isWorkspaceAdmin(authSession.data.value)
)

const rulesQuery = useQuery<AgentRuleList>({
  queryKey: computed(() => ['kitman', 'agent-rules', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listAgentRules',
      createKitmanClient(apiBaseUrl).listAgentRules(props.workspaceId, props.teamId ? { teamId: props.teamId } : {}),
      signal
    )
})

const profilesQuery = useQuery<ModelProfileList>({
  queryKey: computed(() => ['kitman', 'model-profiles', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listModelProfiles',
      createKitmanClient(apiBaseUrl).listModelProfiles(
        props.workspaceId,
        props.teamId ? { teamId: props.teamId } : {}
      ),
      signal
    )
})

const classifiersQuery = useQuery<ClassifierList>({
  queryKey: computed(() => ['kitman', 'classifiers', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listClassifiers',
      createKitmanClient(apiBaseUrl).listClassifiers(
        props.workspaceId,
        props.teamId ? { teamId: props.teamId } : {}
      ),
      signal
    )
})

const agentsQuery = useQuery<ProgramAgentList>({
  queryKey: computed(() => ['kitman', 'program-agents', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramAgentList>(
      'listProgramAgents',
      `${apiBaseUrl}/v1${programCatalogPath('program-agents', props.workspaceId, props.teamId || undefined)}`,
      { credentials: 'include', signal }
    )
})

const loopsQuery = useQuery<ProgramLoopList>({
  queryKey: computed(() => ['kitman', 'program-loops', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramLoopList>(
      'listProgramLoops',
      `${apiBaseUrl}/v1${programCatalogPath('program-loops', props.workspaceId, props.teamId || undefined)}`,
      { credentials: 'include', signal }
    )
})

const serverRules = computed(() => rulesQuery.data.value?.items ?? [])

const profileNames = computed(() => (profilesQuery.data.value?.items ?? []).map(profile => profile.name))

const classifiers = computed(() => classifiersQuery.data.value?.items ?? [])

const agentIds = computed(() => (agentsQuery.data.value?.items ?? []).map(agent => agent.id))

const loopIds = computed(() => (loopsQuery.data.value?.items ?? []).map(loop => loop.id))

const draftOrder = ref<string[]>([])

const draggedIndex = ref<number | undefined>(undefined)

const dragOverIndex = ref<number | undefined>(undefined)

const savingOrder = ref(false)

const reorderError = ref('')

const displayedRules = computed(() => {
  const byId = new Map(serverRules.value.map(rule => [rule.id, rule]))

  const ordered = draftOrder.value.flatMap(id => {
    const rule = byId.get(id)

    return rule ? [rule] : []
  })

  if (ordered.length !== serverRules.value.length) return serverRules.value

  return ordered
})

const orderDirty = computed(() => canEdit.value && ruleOrderChanged(draftOrder.value, serverRules.value))

let lastOrderScopeKey = `${props.workspaceId}:${props.teamId}`

watch(
  [() => `${props.workspaceId}:${props.teamId}`, serverRules] as const,
  ([scopeKey, rules]) => {
    if (scopeKey !== lastOrderScopeKey) {
      lastOrderScopeKey = scopeKey
      draftOrder.value = rules.map(rule => rule.id)

      return
    }

    if (orderDirty.value) return

    draftOrder.value = rules.map(rule => rule.id)
  },
  { immediate: true }
)

const scopeDescription = computed(() =>
  props.teamId
    ? `Rules owned by ${props.teamName ? `Team ${props.teamName}` : 'this Team'}. Applied in order after Workspace rules; a later field wins.`
    : 'Rules owned by the Workspace. Applied in order after Kit defaults; a later field wins.'
)

const ownerLabel = computed(() =>
  props.teamId ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'
)

const editorOpen = ref(false)

const editorRule = shallowRef<AgentRule | undefined>(undefined)

const editorInvoker = shallowRef<HTMLElement>()

const historyOpen = ref(false)

const historyRuleId = ref('')

const historyInvoker = shallowRef<HTMLElement>()

const deletingId = ref('')

const deleteError = ref('')

const deletedRuleId = ref('')

const savedNotice = ref('')

watch(
  () => [props.workspaceId, props.teamId],
  () => {
    draggedIndex.value = undefined
    dragOverIndex.value = undefined
    savingOrder.value = false
    reorderError.value = ''
    deletingId.value = ''
    deleteError.value = ''
    deletedRuleId.value = ''
    savedNotice.value = ''
    editorOpen.value = false
    editorRule.value = undefined
    editorInvoker.value = undefined
    historyOpen.value = false
    historyRuleId.value = ''
    historyInvoker.value = undefined
  }
)

const invalidateRuleConsumers = (workspaceId = props.workspaceId) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: ['kitman', 'agent-rules', workspaceId] }),
    queryClient.invalidateQueries({ queryKey: ['kitman', 'program-agents', workspaceId] }),
    queryClient.invalidateQueries({ queryKey: ['kitman', 'agent-resolved', workspaceId] })
  ])

const openCreate = (event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editorRule.value = undefined
  savedNotice.value = ''
  deleteError.value = ''
  deletedRuleId.value = ''
  reorderError.value = ''
  editorOpen.value = true
}

const openEdit = (rule: AgentRule, event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editorRule.value = rule
  savedNotice.value = ''
  deleteError.value = ''
  deletedRuleId.value = ''
  reorderError.value = ''
  editorOpen.value = true
}

const openHistory = (ruleId: string, event?: MouseEvent) => {
  historyInvoker.value = event?.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  historyRuleId.value = ruleId
  historyOpen.value = true
}

const restoreEditorFocus = () => {
  nextTick(() => editorInvoker.value?.focus())
}

const restoreHistoryFocus = () => {
  nextTick(() => historyInvoker.value?.focus())
}

const onDragStart = (index: number, event: DragEvent) => {
  if (!canEdit.value || savingOrder.value || serverRules.value.length < 2) return

  draggedIndex.value = index
  dragOverIndex.value = index

  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', String(index))
  }
}

const onDragOver = (index: number) => {
  if (savingOrder.value || draggedIndex.value === undefined) return

  dragOverIndex.value = index
}

const onDrop = (targetIndex: number) => {
  const fromIndex = draggedIndex.value

  draggedIndex.value = undefined
  dragOverIndex.value = undefined

  if (!canEdit.value || savingOrder.value || fromIndex === undefined || fromIndex === targetIndex) return

  draftOrder.value = moveRuleId(
    displayedRules.value.map(rule => rule.id),
    fromIndex,
    targetIndex
  )
}

const onDragEnd = () => {
  draggedIndex.value = undefined
  dragOverIndex.value = undefined
}

const moveRule = (index: number, delta: -1 | 1) => {
  if (!canEdit.value || savingOrder.value) return

  draftOrder.value = moveRuleId(
    displayedRules.value.map(rule => rule.id),
    index,
    index + delta
  )
}

const resetOrder = () => {
  draftOrder.value = serverRules.value.map(rule => rule.id)
  reorderError.value = ''
}

const saveOrder = async () => {
  if (!canEdit.value || !orderDirty.value) return

  savingOrder.value = true
  reorderError.value = ''
  savedNotice.value = ''

  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const ruleIds = [...draftOrder.value]
  const isSameScope = () => props.workspaceId === targetWorkspaceId && props.teamId === targetTeamId

  try {
    await kitmanRequest(
      'reorderAgentRules',
      createKitmanClient(apiBaseUrl).reorderAgentRules(targetWorkspaceId, {
        ...(targetTeamId ? { teamId: targetTeamId } : undefined),
        ruleIds
      })
    )

    if (isSameScope()) savedNotice.value = 'Saved rule order.'

    await invalidateRuleConsumers(targetWorkspaceId)
  } catch (error) {
    if (isSameScope()) reorderError.value = agentRuleErrorMessage(error, 'Could not save rule order.')
  } finally {
    if (isSameScope()) savingOrder.value = false
  }
}

const onSaved = async (rule: AgentRule, mode: 'create' | 'edit') => {
  const targetWorkspaceId = rule.owner.workspaceId
  const ruleTeamId = rule.owner.teamId ?? ''

  if (targetWorkspaceId === props.workspaceId && ruleTeamId === props.teamId) {
    savedNotice.value =
      mode === 'edit' ? `Updated rule ${rule.id} (r${rule.revision}).` : `Created rule ${rule.id} (r${rule.revision}).`
  }

  await invalidateRuleConsumers(targetWorkspaceId)
}

const onRestored = async (rule: AgentRule) => {
  const targetWorkspaceId = rule.owner.workspaceId
  const ruleTeamId = rule.owner.teamId ?? ''

  if (targetWorkspaceId === props.workspaceId && ruleTeamId === props.teamId) {
    deletedRuleId.value = ''
    savedNotice.value = `Restored rule ${rule.id} as r${rule.revision}.`
  }

  await invalidateRuleConsumers(targetWorkspaceId)
}

const onDelete = async (rule: AgentRule) => {
  deleteError.value = ''
  deletedRuleId.value = ''
  savedNotice.value = ''
  deletingId.value = rule.id

  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const isSameScope = () => props.workspaceId === targetWorkspaceId && props.teamId === targetTeamId

  try {
    await kitmanRequest(
      'deleteAgentRule',
      createKitmanClient(apiBaseUrl).deleteAgentRule(
        targetWorkspaceId,
        rule.id,
        targetTeamId ? { teamId: targetTeamId } : {}
      )
    )

    if (isSameScope()) deletedRuleId.value = rule.id

    await invalidateRuleConsumers(targetWorkspaceId)
  } catch (error) {
    if (isSameScope()) deleteError.value = agentRuleErrorMessage(error, `Could not delete rule "${rule.id}".`)
  } finally {
    if (isSameScope()) deletingId.value = ''
  }
}

const openDeletedHistory = () => {
  if (!deletedRuleId.value) return

  openHistory(deletedRuleId.value)
}
</script>

<template>
  <section class="space-y-4" aria-label="Agent Rules">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p class="text-sm text-muted">{{ scopeDescription }}</p>
      <UButton v-if="canEdit" icon="i-lucide-plus" label="New rule" @click="openCreate" />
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
      v-if="orderDirty"
      color="info"
      variant="soft"
      icon="i-lucide-arrow-up-down"
      title="Rule order changed"
      description="Save to apply the new evaluation order."
      role="status"
    >
      <template #actions>
        <UButton
          label="Save order"
          icon="i-lucide-check"
          color="primary"
          variant="soft"
          size="xs"
          :loading="savingOrder"
          :disabled="savingOrder"
          @click="saveOrder"
        />
        <UButton
          label="Reset order"
          color="neutral"
          variant="outline"
          size="xs"
          :disabled="savingOrder"
          :title="savingOrder ? 'Wait until the order finishes saving' : undefined"
          @click="resetOrder"
        />
      </template>
    </UAlert>

    <UAlert
      v-if="reorderError"
      color="error"
      variant="soft"
      icon="i-lucide-triangle-alert"
      title="Could not reorder rules"
      :description="reorderError"
      close
      role="alert"
      @update:open="reorderError = ''"
    />

    <UAlert
      v-if="deleteError"
      color="error"
      variant="soft"
      icon="i-lucide-triangle-alert"
      title="Rule could not be deleted"
      :description="deleteError"
      close
      role="alert"
      @update:open="deleteError = ''"
    />

    <UAlert
      v-if="deletedRuleId"
      color="success"
      variant="soft"
      icon="i-lucide-circle-check"
      :title="`Deleted rule ${deletedRuleId}`"
      description="Its revision history remains readable and can be restored."
      close
      role="status"
      :actions="[{ label: 'View history', color: 'neutral', variant: 'outline', onClick: openDeletedHistory }]"
      @update:open="deletedRuleId = ''"
    />

    <UAlert
      v-if="rulesQuery.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-shield-alert"
      title="Agent Rules failed to load"
      :description="rulesQuery.error.value?.message"
      role="alert"
      :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => rulesQuery.refetch() }]"
    />

    <UAlert
      v-if="classifiersQuery.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-shield-alert"
      title="Classifiers failed to load"
      :description="`${classifiersQuery.error.value?.message ?? 'Could not load Classifiers.'} tag.* Facts cannot be loaded or validated until Classifiers load.`"
      role="alert"
      :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => classifiersQuery.refetch() }]"
    />

    <div v-if="rulesQuery.isPending.value" class="space-y-3" aria-label="Loading Agent Rules" aria-busy="true">
      <USkeleton v-for="index in 3" :key="index" class="h-24" />
    </div>

    <div
      v-else-if="!rulesQuery.isError.value && displayedRules.length === 0"
      class="kitman-empty-ledger"
      role="status"
    >
      <div>
        <UIcon name="i-lucide-list-filter" />
        <strong>No Agent Rules yet</strong>
        <p v-if="canEdit">Create a rule to change candidates, effort, skills, or instructions for matching Agents.</p>
        <p v-else>No rules apply at this scope.</p>
      </div>
    </div>

    <div
      v-else-if="!rulesQuery.isError.value && displayedRules.length > 0"
      id="agent-rule-results"
      class="kitman-resource-ledger"
    >
      <article
        v-for="(rule, index) in displayedRules"
        :key="rule.id"
        class="kitman-resource-row"
        :class="{ 'ring-2 ring-primary/40': dragOverIndex === index && draggedIndex !== undefined && draggedIndex !== index }"
        :data-rule-id="rule.id"
        :draggable="canEdit && !savingOrder && displayedRules.length > 1"
        @dragstart="onDragStart(index, $event)"
        @dragover.prevent="onDragOver(index)"
        @drop.prevent="onDrop(index)"
        @dragend="onDragEnd"
      >
        <div class="kitman-resource-copy">
          <div class="flex flex-wrap items-center gap-2">
            <span
              v-if="canEdit && displayedRules.length > 1"
              class="inline-flex items-center text-muted"
              :class="savingOrder ? 'cursor-not-allowed opacity-40' : 'cursor-grab'"
              data-drag-handle
              :title="savingOrder ? 'Wait until the order finishes saving' : 'Drag to reorder'"
              aria-hidden="true"
            >
              <UIcon name="i-lucide-grip-vertical" class="size-4" />
            </span>
            <UBadge color="neutral" variant="subtle" size="xs">#{{ index + 1 }}</UBadge>
            <UBadge v-if="rule.match.facts" color="info" variant="subtle" size="xs">Conditional</UBadge>
            <h2 class="kitman-resource-title m-0">{{ formatRuleMatchSummary(rule.match) }}</h2>
            <span class="text-xs text-muted">{{ rule.id }} · r{{ rule.revision }}</span>
            <UBadge
              v-for="flag in rule.flags"
              :key="`${flag.kind}:${flag.name}`"
              color="warning"
              variant="subtle"
              size="xs"
            >
              {{ formatRuleFlagBadge(flag) }}
            </UBadge>
          </div>

          <div class="kitman-resource-facts">
            <span v-for="fact in formatRuleSetFacts(rule.set)" :key="fact.label" class="kitman-resource-fact">
              {{ fact.label }} <strong>{{ fact.value }}</strong>
            </span>
            <span v-if="formatRuleSetFacts(rule.set).length === 0" class="kitman-resource-fact text-muted">
              No field patches set
            </span>
          </div>

          <UAlert
            v-if="rule.flags.length > 0"
            class="mt-3"
            color="warning"
            variant="subtle"
            icon="i-lucide-triangle-alert"
            title="Needs attention"
            role="status"
          >
            <template #description>
              <ul class="list-disc space-y-0.5 pl-4">
                <li v-for="flag in rule.flags" :key="`${flag.kind}:${flag.name}`">
                  {{ formatRuleFlagReason(flag) }}
                </li>
              </ul>
            </template>
          </UAlert>
        </div>

        <div class="kitman-resource-actions">
          <template v-if="canEdit && displayedRules.length > 1">
            <UButton
              icon="i-lucide-arrow-up"
              size="xs"
              color="neutral"
              variant="ghost"
              :aria-label="`Move rule ${rule.id} up`"
              :disabled="savingOrder || index === 0"
              :title="savingOrder ? 'Wait until the order finishes saving' : index === 0 ? 'Already first' : `Move rule ${rule.id} up`"
              @click="moveRule(index, -1)"
            />
            <UButton
              icon="i-lucide-arrow-down"
              size="xs"
              color="neutral"
              variant="ghost"
              :aria-label="`Move rule ${rule.id} down`"
              :disabled="savingOrder || index === displayedRules.length - 1"
              :title="savingOrder ? 'Wait until the order finishes saving' : index === displayedRules.length - 1 ? 'Already last' : `Move rule ${rule.id} down`"
              @click="moveRule(index, 1)"
            />
          </template>
          <UButton
            v-if="canEdit"
            icon="i-lucide-pencil"
            label="Edit"
            size="xs"
            color="neutral"
            variant="outline"
            @click="openEdit(rule, $event)"
          />
          <UButton
            icon="i-lucide-history"
            label="History"
            size="xs"
            color="neutral"
            variant="ghost"
            @click="openHistory(rule.id, $event)"
          />
          <CommonConfirmAction
            v-if="canEdit"
            label="Delete"
            confirm-label="Delete"
            icon="i-lucide-trash-2"
            size="xs"
            color="error"
            variant="ghost"
            :aria-label="`Delete rule ${rule.id}`"
            :loading="deletingId === rule.id"
            @confirm="onDelete(rule)"
          />
        </div>
      </article>
    </div>

    <AgentRuleEditorModal
      v-model:open="editorOpen"
      :workspace-id="workspaceId"
      :team-id="teamId"
      :team-name="teamName"
      :rule="editorRule"
      :profile-names="profileNames"
      :agent-ids="agentIds"
      :loop-ids="loopIds"
      :classifiers="classifiers"
      :classifiers-unavailable="classifiersQuery.isError.value"
      @saved="onSaved"
      @after-leave="restoreEditorFocus"
    />

    <AgentRuleHistoryModal
      v-model:open="historyOpen"
      :workspace-id="workspaceId"
      :owner-team-id="teamId"
      :rule-id="historyRuleId"
      :owner-label="ownerLabel"
      :can-edit="canEdit"
      @restored="onRestored"
      @after-leave="restoreHistoryFocus"
    />
  </section>
</template>
