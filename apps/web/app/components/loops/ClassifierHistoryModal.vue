<script setup lang="ts">
import type { Classifier, ClassifierHistory, ClassifierRevision } from '@kitman/core'
import { kitmanRequest } from '~/utils/browser-request'
import {
  canRestoreClassifierRevision,
  classifierActionColor,
  classifierErrorMessage,
  classifierModelStageOf,
  classifierStaticEntriesOf,
  formatClassifierModelSummary,
  formatClassifierStaticSummary,
  sortClassifierRevisionsNewestFirst
} from '~/utils/classifiers'

const props = defineProps<{
  workspaceId: string
  ownerTeamId: string
  classifierName: string
  ownerLabel: string
  canEdit: boolean
}>()

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  restored: [classifier: Classifier]
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const queryClient = useQueryClient()

const history = useQuery<ClassifierHistory>({
  queryKey: computed(() => [
    'kitman',
    'classifiers',
    'history',
    props.workspaceId,
    props.ownerTeamId,
    props.classifierName
  ]),
  enabled: useHydratedQueryEnabled(() => open.value && Boolean(props.workspaceId) && Boolean(props.classifierName)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'classifierHistory',
      createKitmanClient(apiBaseUrl).classifierHistory(
        props.workspaceId,
        props.classifierName,
        props.ownerTeamId ? { teamId: props.ownerTeamId } : {}
      ),
      signal
    )
})

const revisions = computed(() => sortClassifierRevisionsNewestFirst(history.data.value?.items ?? []))

const modelStageSummaryOf = (revision: ClassifierRevision): string | undefined => {
  const stage = classifierModelStageOf(revision)

  return stage === undefined ? undefined : formatClassifierModelSummary(stage)
}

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

const onRestore = async (item: ClassifierRevision) => {
  restoreError.value = ''
  restoreSuccess.value = ''
  restoringRevision.value = item.revision

  const targetWorkspaceId = props.workspaceId
  const targetOwnerTeamId = props.ownerTeamId
  const targetClassifierName = props.classifierName

  const isSameTarget = () =>
    props.workspaceId === targetWorkspaceId &&
    props.ownerTeamId === targetOwnerTeamId &&
    props.classifierName === targetClassifierName

  try {
    const restored = await kitmanRequest(
      'restoreClassifier',
      createKitmanClient(apiBaseUrl).restoreClassifier(targetWorkspaceId, targetClassifierName, {
        ...(targetOwnerTeamId ? { teamId: targetOwnerTeamId } : undefined),
        revision: item.revision
      })
    )

    if (!isSameTarget()) {
      await queryClient.invalidateQueries({ queryKey: ['kitman', 'classifiers', targetWorkspaceId] })

      return
    }

    restoreSuccess.value = `Restored r${item.revision} as r${restored.revision}.`
    emit('restored', restored)
    await Promise.all([
      history.refetch(),
      queryClient.invalidateQueries({ queryKey: ['kitman', 'classifiers', targetWorkspaceId] })
    ])
  } catch (error) {
    if (isSameTarget()) restoreError.value = classifierErrorMessage(error, 'Could not restore this revision.')
  } finally {
    if (isSameTarget()) restoringRevision.value = undefined
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="`${classifierName} history`"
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
            This Classifier is currently deleted. Restore any earlier non-deleted revision to bring it back.
          </p>

          <ol class="divide-y divide-default border-y border-default" aria-label="Classifier revisions">
            <li
              v-for="item in revisions"
              :key="item.id"
              class="flex flex-wrap items-start justify-between gap-3 py-3"
              :data-revision="item.revision"
            >
              <div class="min-w-0 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                  <strong class="text-sm font-semibold">r{{ item.revision }}</strong>
                  <UBadge :color="classifierActionColor(item.action)" variant="subtle" size="xs">
                    {{ item.action }}
                  </UBadge>
                  <UBadge color="neutral" variant="subtle" size="xs">
                    {{ item.cardinality }}
                  </UBadge>
                  <span v-if="item.restoredFromRevision !== undefined" class="text-xs text-muted">
                    from r{{ item.restoredFromRevision }}
                  </span>
                  <span class="text-xs text-muted">
                    <CommonTimestamp :at="item.createdAt" />
                  </span>
                </div>
                <p class="text-xs text-muted">{{ item.description }}</p>
                <div class="kitman-resource-facts mt-1">
                  <span class="kitman-resource-fact">
                    Tags <strong>{{ item.tags.map(tag => tag.name).join(', ') }}</strong>
                  </span>
                  <span v-for="(entry, idx) in classifierStaticEntriesOf(item)" :key="idx" class="kitman-resource-fact">
                    {{ formatClassifierStaticSummary(entry) }}
                  </span>
                  <span v-if="modelStageSummaryOf(item)" class="kitman-resource-fact">
                    Model stage {{ modelStageSummaryOf(item) }}
                  </span>
                </div>
              </div>

              <UButton
                v-if="canEdit && history.data.value && canRestoreClassifierRevision(item, history.data.value)"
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
