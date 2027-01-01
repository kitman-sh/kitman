<script setup lang="ts">
import type { ModelProfileHistory, ModelProfileRevision, ModelProfileSaved, ModelProfileWarning } from '@kitman/core'
import { kitmanRequest } from '~/utils/browser-request'
import { harnessLabel } from '~/utils/model-routing'
import {
  canRestoreRevision,
  formatContextWindow,
  modelProfileActionColor,
  modelProfileErrorMessage,
  sortRevisionsNewestFirst
} from '~/utils/model-profiles'

const props = defineProps<{
  workspaceId: string
  /** Exact Owner Team id of the Profile whose history is shown, or empty string for Workspace. */
  ownerTeamId: string
  profileName: string
  ownerLabel: string
  canEdit: boolean
}>()

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  restored: [saved: ModelProfileSaved]
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const queryClient = useQueryClient()

const history = useQuery<ModelProfileHistory>({
  queryKey: computed(() => [
    'kitman',
    'model-profiles',
    'history',
    props.workspaceId,
    props.ownerTeamId,
    props.profileName
  ]),
  enabled: useHydratedQueryEnabled(() => open.value && Boolean(props.workspaceId) && Boolean(props.profileName)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'modelProfileHistory',
      createKitmanClient(apiBaseUrl).modelProfileHistory(
        props.workspaceId,
        props.profileName,
        props.ownerTeamId ? { teamId: props.ownerTeamId } : {}
      ),
      signal
    )
})

const revisions = computed(() => sortRevisionsNewestFirst(history.data.value?.items ?? []))

const restoringRevision = ref<number>()

const restoreError = ref('')

const restoreWarnings = ref<readonly ModelProfileWarning[]>([])

const restoreSuccess = ref('')

watch(open, isOpen => {
  if (isOpen) {
    restoreError.value = ''
    restoreWarnings.value = []
    restoreSuccess.value = ''
    restoringRevision.value = undefined
  }
})

const onRestore = async (item: ModelProfileRevision) => {
  restoreError.value = ''
  restoreWarnings.value = []
  restoreSuccess.value = ''
  restoringRevision.value = item.revision

  const targetWorkspaceId = props.workspaceId
  const targetOwnerTeamId = props.ownerTeamId
  const targetProfileName = props.profileName

  const isSameTarget = () =>
    props.workspaceId === targetWorkspaceId &&
    props.ownerTeamId === targetOwnerTeamId &&
    props.profileName === targetProfileName

  try {
    const saved = await kitmanRequest(
      'restoreModelProfile',
      createKitmanClient(apiBaseUrl).restoreModelProfile(targetWorkspaceId, targetProfileName, {
        ...(targetOwnerTeamId ? { teamId: targetOwnerTeamId } : undefined),
        revision: item.revision
      })
    )

    if (!isSameTarget()) {
      await queryClient.invalidateQueries({ queryKey: ['kitman', 'model-profiles', targetWorkspaceId] })

      return
    }

    restoreSuccess.value = `Restored r${item.revision} as r${saved.profile.revision}.`
    restoreWarnings.value = saved.warnings
    emit('restored', saved)
    await Promise.all([
      history.refetch(),
      queryClient.invalidateQueries({ queryKey: ['kitman', 'model-profiles', targetWorkspaceId] })
    ])
  } catch (error) {
    if (isSameTarget()) restoreError.value = modelProfileErrorMessage(error, 'Could not restore this revision.')
  } finally {
    if (isSameTarget()) restoringRevision.value = undefined
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="`${profileName} history`"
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
          :color="restoreWarnings.length > 0 ? 'warning' : 'success'"
          variant="soft"
          :icon="restoreWarnings.length > 0 ? 'i-lucide-triangle-alert' : 'i-lucide-circle-check'"
          :title="restoreWarnings.length > 0 ? 'Revision restored with warnings' : 'Revision restored'"
          role="status"
        >
          <template #description>
            <p>{{ restoreSuccess }}</p>
            <ul v-if="restoreWarnings.length > 0" class="mt-1.5 list-disc space-y-1 pl-4">
              <li v-for="(warning, index) in restoreWarnings" :key="`${warning.code}-${index}`">{{ warning.message }}</li>
            </ul>
          </template>
        </UAlert>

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
            This Profile is currently deleted. Restore any earlier non-deleted revision to bring it back.
          </p>

          <ol class="divide-y divide-default border-y border-default" aria-label="Profile revisions">
            <li
              v-for="item in revisions"
              :key="item.id"
              class="flex flex-wrap items-start justify-between gap-3 py-3"
              :data-revision="item.revision"
            >
              <div class="min-w-0 space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                  <strong class="text-sm font-semibold">r{{ item.revision }}</strong>
                  <UBadge :color="modelProfileActionColor(item.action)" variant="subtle" size="xs">
                    {{ item.action }}
                  </UBadge>
                  <span v-if="item.restoredFromRevision !== undefined" class="text-xs text-muted">
                    from r{{ item.restoredFromRevision }}
                  </span>
                  <span class="text-xs text-muted">
                    <CommonTimestamp :at="item.createdAt" />
                  </span>
                </div>
                <div class="kitman-resource-facts mt-1">
                  <span class="kitman-resource-fact">Harness <strong>{{ harnessLabel(item.harness) }}</strong></span>
                  <span class="kitman-resource-fact">Model <strong>{{ item.model }}</strong></span>
                  <span v-if="item.effort" class="kitman-resource-fact">Effort <strong>{{ item.effort }}</strong></span>
                  <span v-if="item.contextWindow !== undefined" class="kitman-resource-fact">
                    Context <strong>{{ formatContextWindow(item.contextWindow) }}</strong>
                  </span>
                </div>
              </div>

              <UButton
                v-if="canEdit && history.data.value && canRestoreRevision(item, history.data.value)"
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
