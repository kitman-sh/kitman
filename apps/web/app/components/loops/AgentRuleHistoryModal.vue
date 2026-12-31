<script setup lang="ts">
import type { AgentRule, AgentRuleHistory, AgentRuleRevision } from '@kitman/core'
import {
  agentRuleErrorMessage,
  canRestoreRuleRevision,
  formatRuleMatchSummary,
  formatRuleSetFacts,
  ruleRevisionActionColor,
  sortRuleRevisionsNewestFirst
} from '~/utils/agent-rules'
import { kitmanRequest } from '~/utils/browser-request'

const props = defineProps<{
  workspaceId: string
  ownerTeamId: string
  ruleId: string
  ownerLabel: string
  canEdit: boolean
}>()

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  restored: [rule: AgentRule]
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const queryClient = useQueryClient()

const history = useQuery<AgentRuleHistory>({
  queryKey: computed(() => [
    'kitman',
    'agent-rules',
    'history',
    props.workspaceId,
    props.ownerTeamId,
    props.ruleId
  ]),
  enabled: useHydratedQueryEnabled(() => open.value && Boolean(props.workspaceId) && Boolean(props.ruleId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'agentRuleHistory',
      createKitmanClient(apiBaseUrl).agentRuleHistory(
        props.workspaceId,
        props.ruleId,
        props.ownerTeamId ? { teamId: props.ownerTeamId } : {}
      ),
      signal
    )
})

const revisions = computed(() => sortRuleRevisionsNewestFirst(history.data.value?.items ?? []))

const restoringRevision = ref<number>()

const restoreError = ref('')

const restoreSuccess = ref('')

watch(open, isOpen => {
  if (isOpen) {
    restoreError.value = ''
    restoreSuccess.value = ''
    restoringRevision.value = undefined
  }
})

const onRestore = async (item: AgentRuleRevision) => {
  restoreError.value = ''
  restoreSuccess.value = ''
  restoringRevision.value = item.revision

  const targetWorkspaceId = props.workspaceId
  const targetOwnerTeamId = props.ownerTeamId
  const targetRuleId = props.ruleId

  const isSameTarget = () =>
    props.workspaceId === targetWorkspaceId &&
    props.ownerTeamId === targetOwnerTeamId &&
    props.ruleId === targetRuleId

  try {
    const restored = await kitmanRequest(
      'restoreAgentRule',
      createKitmanClient(apiBaseUrl).restoreAgentRule(targetWorkspaceId, targetRuleId, {
        ...(targetOwnerTeamId ? { teamId: targetOwnerTeamId } : undefined),
        revision: item.revision
      })
    )

    if (!isSameTarget()) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['kitman', 'agent-rules', targetWorkspaceId] }),
        queryClient.invalidateQueries({ queryKey: ['kitman', 'program-agents', targetWorkspaceId] }),
        queryClient.invalidateQueries({ queryKey: ['kitman', 'agent-resolved', targetWorkspaceId] })
      ])

      return
    }

    restoreSuccess.value = `Restored r${item.revision} as r${restored.revision}.`
    emit('restored', restored)
    await Promise.all([
      history.refetch(),
      queryClient.invalidateQueries({ queryKey: ['kitman', 'agent-rules', targetWorkspaceId] }),
      queryClient.invalidateQueries({ queryKey: ['kitman', 'program-agents', targetWorkspaceId] }),
      queryClient.invalidateQueries({ queryKey: ['kitman', 'agent-resolved', targetWorkspaceId] })
    ])
  } catch (error) {
    if (isSameTarget()) restoreError.value = agentRuleErrorMessage(error, 'Could not restore this revision.')
  } finally {
    if (isSameTarget()) restoringRevision.value = undefined
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="`Rule ${ruleId} history`"
    :description="`Immutable revision history for ${ownerLabel}.`"
    :ui="{ content: 'w-full sm:max-w-2xl', footer: 'justify-end' }"
    @after:leave="emit('afterLeave')"
  >
    <template #body>
      <div class="space-y-4">
        <UAlert
          v-if="restoreError"
          color="error"
          variant="soft"
          icon="i-lucide-triangle-alert"
          title="Could not restore revision"
          :description="restoreError"
          role="alert"
        />

        <UAlert
          v-if="restoreSuccess"
          color="success"
          variant="soft"
          icon="i-lucide-circle-check"
          title="Revision restored"
          :description="restoreSuccess"
          role="status"
        />

        <UAlert
          v-if="history.isError.value"
          color="error"
          variant="soft"
          icon="i-lucide-shield-alert"
          title="History failed to load"
          :description="history.error.value?.message"
          role="alert"
          :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => history.refetch() }]"
        />

        <div v-else-if="history.isPending.value" class="space-y-2" aria-label="Loading history" aria-busy="true">
          <USkeleton v-for="index in 3" :key="index" class="h-16" />
        </div>

        <div v-else-if="revisions.length === 0" class="text-sm text-muted" role="status">
          No revisions recorded yet.
        </div>

        <template v-else>
          <p v-if="history.data.value?.deleted" class="text-sm text-muted">
            This rule is currently deleted. Restore any earlier non-deleted revision to bring it back.
          </p>

          <ol class="divide-y divide-default border-y border-default" aria-label="Rule revisions">
            <li
              v-for="item in revisions"
              :key="item.id"
              class="flex flex-wrap items-start justify-between gap-3 py-3"
              :data-revision="item.revision"
            >
              <div class="min-w-0 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                  <strong class="text-sm font-semibold">r{{ item.revision }}</strong>
                  <UBadge :color="ruleRevisionActionColor(item.action)" variant="subtle" size="xs">
                    {{ item.action }}
                  </UBadge>
                  <span v-if="item.restoredFromRevision !== undefined" class="text-xs text-muted">
                    from r{{ item.restoredFromRevision }}
                  </span>
                  <span class="text-xs text-muted">pos {{ item.position + 1 }}</span>
                  <span class="text-xs text-muted">by {{ item.createdBy }}</span>
                  <span class="text-xs text-muted">
                    <CommonTimestamp :at="item.createdAt" />
                  </span>
                </div>
                <div class="kitman-resource-facts mt-1">
                  <span class="kitman-resource-fact">Match <strong>{{ formatRuleMatchSummary(item.match) }}</strong></span>
                  <span v-for="fact in formatRuleSetFacts(item.set)" :key="fact.label" class="kitman-resource-fact">
                    {{ fact.label }} <strong>{{ fact.value }}</strong>
                  </span>
                </div>
              </div>

              <UButton
                v-if="canEdit && history.data.value && canRestoreRuleRevision(item, history.data.value)"
                :label="`Restore r${item.revision}`"
                icon="i-lucide-rotate-ccw"
                size="xs"
                color="neutral"
                variant="outline"
                :loading="restoringRevision === item.revision"
                :disabled="restoringRevision !== undefined"
                :title="restoringRevision !== undefined && restoringRevision !== item.revision ? 'Wait until the other revision is restored' : undefined"
                @click="onRestore(item)"
              />
            </li>
          </ol>
        </template>
      </div>
    </template>

    <template #footer="{ close }">
      <UButton label="Close" color="neutral" variant="outline" @click="close" />
    </template>
  </UModal>
</template>
