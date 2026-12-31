<script setup lang="ts">
import type { Classifier, ClassifierList, ModelProfileDeletedRuleRef } from '@kitman/core'
import ClassifierEditorModal, { type ClassifierEditorMode } from '~/components/loops/ClassifierEditorModal.vue'
import ClassifierHistoryModal from '~/components/loops/ClassifierHistoryModal.vue'
import { agentMarks } from '~/utils/agent-catalog'
import { kitmanRequest } from '~/utils/browser-request'
import {
  classifierErrorMessage,
  classifierScopeLabel,
  classifierStaticEntriesOf,
  formatClassifierStaticSummary,
  isTeamOwnedClassifier,
  isTeamShadowClassifier
} from '~/utils/classifiers'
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
 * Edit permissions match the API (ADR-0145):
 * - Workspace Classifiers require Workspace owner or admin.
 * - Team Classifiers require Team content access (any member who can open the Team).
 */
const canEdit = computed(() =>
  props.teamId ? authSession.data.value?.workspaceRole !== undefined : isWorkspaceAdmin(authSession.data.value)
)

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

const workspaceClassifiersQuery = useQuery<ClassifierList>({
  queryKey: computed(() => ['kitman', 'classifiers', props.workspaceId, '']),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId) && Boolean(props.teamId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest('listClassifiers', createKitmanClient(apiBaseUrl).listClassifiers(props.workspaceId), signal)
})

const items = computed(() => classifiersQuery.data.value?.items ?? [])

const workspaceClassifierNames = computed(() => {
  if (!props.teamId) return new Set(items.value.map(item => item.name))

  return new Set((workspaceClassifiersQuery.data.value?.items ?? []).map(item => item.name))
})

const marks = computed(() => agentMarks(items.value.map(item => item.name)))

const scopeDescription = computed(() =>
  props.teamId
    ? `Classifiers effective for ${props.teamName ? `Team ${props.teamName}` : 'this Team'}. Team Classifiers shadow Workspace Classifiers of the same name.`
    : 'Classifiers owned by the Workspace. Teams inherit these unless they define a Team shadow of the same name.'
)

const editorOpen = ref(false)

const editorMode = ref<ClassifierEditorMode>('create')

const editorClassifier = shallowRef<Classifier | undefined>(undefined)

const editorInvoker = shallowRef<HTMLElement>()

const historyOpen = ref(false)

const historyClassifierName = ref('')

const historyOwnerTeamId = ref('')

const historyOwnerLabel = ref('')

const historyInvoker = shallowRef<HTMLElement>()

const deletingName = ref('')

const deleteError = ref('')

const deletedNotice = shallowRef<{
  readonly name: string
  readonly ownerTeamId: string
  readonly ownerLabel: string
  readonly isTeamShadow: boolean
  readonly shadowedRules?: readonly ModelProfileDeletedRuleRef[]
}>()

const savedNotice = ref('')

watch(
  () => [props.workspaceId, props.teamId],
  () => {
    deletingName.value = ''
    deleteError.value = ''
    deletedNotice.value = undefined
    savedNotice.value = ''
    editorOpen.value = false
    editorClassifier.value = undefined
    editorInvoker.value = undefined
    historyOpen.value = false
    historyClassifierName.value = ''
    historyOwnerTeamId.value = ''
    historyOwnerLabel.value = ''
    historyInvoker.value = undefined
  }
)

const openCreate = (event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editorMode.value = 'create'
  editorClassifier.value = undefined
  savedNotice.value = ''
  deleteError.value = ''
  deletedNotice.value = undefined
  editorOpen.value = true
}

const openEdit = (classifier: Classifier, event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editorMode.value = 'edit'
  editorClassifier.value = classifier
  savedNotice.value = ''
  deleteError.value = ''
  deletedNotice.value = undefined
  editorOpen.value = true
}

const openOverride = (classifier: Classifier, event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editorMode.value = 'override'
  editorClassifier.value = classifier
  savedNotice.value = ''
  deleteError.value = ''
  deletedNotice.value = undefined
  editorOpen.value = true
}

const openHistory = (
  target: { readonly name: string; readonly ownerTeamId: string; readonly ownerLabel: string },
  event?: MouseEvent
) => {
  historyInvoker.value = event?.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  historyClassifierName.value = target.name
  historyOwnerTeamId.value = target.ownerTeamId
  historyOwnerLabel.value = target.ownerLabel
  historyOpen.value = true
}

const restoreEditorFocus = () => {
  nextTick(() => editorInvoker.value?.focus())
}

const restoreHistoryFocus = () => {
  nextTick(() => historyInvoker.value?.focus())
}

const ownerTeamIdOf = (classifier: Classifier) => classifier.owner.teamId ?? ''

const ownerLabelOf = (classifier: Classifier) =>
  isTeamOwnedClassifier(classifier) ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'

const canEditRow = (classifier: Classifier) => {
  if (!canEdit.value) return false

  return props.teamId ? isTeamOwnedClassifier(classifier) : !isTeamOwnedClassifier(classifier)
}

const canOverrideRow = (classifier: Classifier) =>
  Boolean(props.teamId) && canEdit.value && !isTeamOwnedClassifier(classifier)

const historyCanEdit = computed(() => {
  if (!historyOwnerTeamId.value) return isWorkspaceAdmin(authSession.data.value)

  return authSession.data.value?.workspaceRole !== undefined
})

const invalidateClassifiers = (workspaceId = props.workspaceId) =>
  queryClient.invalidateQueries({ queryKey: ['kitman', 'classifiers', workspaceId] })

const onSaved = async (result: { readonly classifier: Classifier; readonly mode: ClassifierEditorMode }) => {
  const { classifier, mode } = result
  const targetWorkspaceId = classifier.owner.workspaceId

  if (targetWorkspaceId !== props.workspaceId || ownerTeamIdOf(classifier) !== props.teamId) {
    await invalidateClassifiers(targetWorkspaceId)

    return
  }

  savedNotice.value =
    mode === 'edit'
      ? `Updated ${classifier.name} (r${classifier.revision}).`
      : mode === 'override'
        ? `Created Team shadow ${classifier.name} (r${classifier.revision}).`
        : `Created ${classifier.name} (r${classifier.revision}).`

  await invalidateClassifiers(targetWorkspaceId)
}

const onRestored = async (classifier: Classifier) => {
  const targetWorkspaceId = classifier.owner.workspaceId
  const savedTeamId = ownerTeamIdOf(classifier)

  if (targetWorkspaceId !== props.workspaceId || (savedTeamId !== '' && savedTeamId !== props.teamId)) {
    await invalidateClassifiers(targetWorkspaceId)

    return
  }

  deletedNotice.value = undefined
  savedNotice.value = `Restored ${classifier.name} as r${classifier.revision}.`
  await invalidateClassifiers(targetWorkspaceId)
}

const onDelete = async (classifier: Classifier) => {
  deleteError.value = ''
  deletedNotice.value = undefined
  savedNotice.value = ''
  deletingName.value = classifier.name

  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const ownerTeamId = ownerTeamIdOf(classifier)
  const ownerLabel = ownerLabelOf(classifier)
  const wasTeamShadow = isTeamShadowClassifier(classifier, targetTeamId, workspaceClassifierNames.value)
  const isSameScope = () => props.workspaceId === targetWorkspaceId && props.teamId === targetTeamId

  try {
    const deleted = await kitmanRequest(
      'deleteClassifier',
      createKitmanClient(apiBaseUrl).deleteClassifier(
        targetWorkspaceId,
        classifier.name,
        ownerTeamId ? { teamId: ownerTeamId } : {}
      )
    )

    if (isSameScope()) {
      deletedNotice.value = {
        name: deleted.name,
        ownerTeamId,
        ownerLabel,
        isTeamShadow: wasTeamShadow,
        ...(deleted.shadowedRules && deleted.shadowedRules.length > 0
          ? { shadowedRules: deleted.shadowedRules }
          : undefined)
      }
    }

    await invalidateClassifiers(targetWorkspaceId)
  } catch (error) {
    if (isSameScope())
      deleteError.value = classifierErrorMessage(error, `Could not delete Classifier "${classifier.name}".`)
  } finally {
    if (isSameScope()) deletingName.value = ''
  }
}

const openDeletedHistory = () => {
  const notice = deletedNotice.value

  if (!notice) return

  openHistory({ name: notice.name, ownerTeamId: notice.ownerTeamId, ownerLabel: notice.ownerLabel })
}
</script>

<template>
  <section class="space-y-4" aria-label="Classifiers">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p class="text-sm text-muted">{{ scopeDescription }}</p>
      <UButton v-if="canEdit" icon="i-lucide-plus" label="New classifier" @click="openCreate" />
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
      v-if="deleteError"
      color="error"
      variant="soft"
      icon="i-lucide-triangle-alert"
      title="Classifier could not be deleted"
      :description="deleteError"
      close
      role="alert"
      @update:open="deleteError = ''"
    />

    <UAlert
      v-if="deletedNotice"
      :color="deletedNotice.shadowedRules ? 'warning' : 'success'"
      variant="soft"
      :icon="deletedNotice.shadowedRules ? 'i-lucide-triangle-alert' : 'i-lucide-circle-check'"
      :title="deletedNotice.isTeamShadow || deletedNotice.shadowedRules ? `Deleted Team shadow ${deletedNotice.name}` : `Deleted Classifier ${deletedNotice.name}`"
      close
      role="status"
      :actions="[{ label: 'View history', color: 'neutral', variant: 'outline', onClick: openDeletedHistory }]"
      @update:open="deletedNotice = undefined"
    >
      <template #description>
        <template v-if="deletedNotice.shadowedRules">
          <p class="mb-1.5">These Team rules now read the Workspace Classifier:</p>
          <ul class="list-disc space-y-1 pl-4">
            <li v-for="rule in deletedNotice.shadowedRules" :key="rule.id">
              <strong>{{ rule.id }}</strong> ({{ rule.summary }})
            </li>
          </ul>
        </template>
        <p v-else>Its revision history remains readable and can be restored.</p>
      </template>
    </UAlert>

    <UAlert
      v-if="classifiersQuery.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-shield-alert"
      title="Classifiers failed to load"
      :description="classifiersQuery.error.value?.message"
      role="alert"
      :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => classifiersQuery.refetch() }]"
    />

    <UAlert
      v-if="teamId && workspaceClassifiersQuery.isError.value"
      color="warning"
      variant="soft"
      icon="i-lucide-triangle-alert"
      title="Workspace Classifiers failed to load"
      :description="workspaceClassifiersQuery.error.value?.message
        ? `${workspaceClassifiersQuery.error.value.message} Team shadow badges may be incomplete until it reloads.`
        : 'Team shadow badges may be incomplete until it reloads.'"
      role="alert"
      :actions="[{ label: 'Retry', color: 'warning', variant: 'soft', onClick: () => workspaceClassifiersQuery.refetch() }]"
    />

    <div v-if="classifiersQuery.isPending.value" class="space-y-3" aria-label="Loading Classifiers" aria-busy="true">
      <USkeleton v-for="index in 3" :key="index" class="h-24" />
    </div>

    <div
      v-else-if="!classifiersQuery.isError.value && items.length === 0"
      class="kitman-empty-ledger"
      role="status"
    >
      <div>
        <UIcon name="i-lucide-tags" />
        <strong>No Classifiers yet</strong>
        <p>Create a Classifier to tag work from platform and work Facts so conditional Agent Rules can read <code>tag.&lt;name&gt;</code>.</p>
      </div>
    </div>

    <div
      v-else-if="!classifiersQuery.isError.value && items.length > 0"
      id="classifier-results"
      class="kitman-resource-ledger"
    >
      <article v-for="classifier in items" :key="classifier.id" class="kitman-resource-row" :data-classifier="classifier.name">
        <span class="kitman-resource-mark" aria-hidden="true">{{ marks.get(classifier.name) }}</span>
        <div class="kitman-resource-copy">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="kitman-resource-title m-0">{{ classifier.name }}</h2>
            <UBadge
              :color="isTeamShadowClassifier(classifier, teamId, workspaceClassifierNames) ? 'warning' : 'neutral'"
              variant="subtle"
              size="xs"
            >
              {{ classifierScopeLabel(classifier, teamId, workspaceClassifierNames) }}
            </UBadge>
            <UBadge color="neutral" variant="outline" size="xs">
              {{ classifier.cardinality }}
            </UBadge>
            <span class="text-xs text-muted">r{{ classifier.revision }}</span>
          </div>

          <p class="mt-1 text-sm text-muted">{{ classifier.description }}</p>

          <div class="kitman-resource-facts mt-2">
            <span class="kitman-resource-fact">
              Tags <strong>{{ classifier.tags.map(tag => tag.name).join(', ') }}</strong>
            </span>
            <span class="kitman-resource-fact">
              Static entries <strong>{{ classifierStaticEntriesOf(classifier).length }}</strong>
            </span>
          </div>

          <ul v-if="classifierStaticEntriesOf(classifier).length > 0" class="mt-2 space-y-1 text-xs text-muted">
            <li v-for="(entry, index) in classifierStaticEntriesOf(classifier)" :key="index">
              {{ formatClassifierStaticSummary(entry) }}
            </li>
          </ul>
        </div>

        <div class="kitman-resource-actions">
          <UButton
            v-if="canEditRow(classifier)"
            icon="i-lucide-pencil"
            label="Edit"
            size="xs"
            color="neutral"
            variant="outline"
            @click="openEdit(classifier, $event)"
          />
          <UButton
            v-if="canOverrideRow(classifier)"
            icon="i-lucide-layers"
            label="Override"
            size="xs"
            color="neutral"
            variant="outline"
            @click="openOverride(classifier, $event)"
          />
          <UButton
            icon="i-lucide-history"
            label="History"
            size="xs"
            color="neutral"
            variant="ghost"
            @click="openHistory({ name: classifier.name, ownerTeamId: ownerTeamIdOf(classifier), ownerLabel: ownerLabelOf(classifier) }, $event)"
          />
          <CommonConfirmAction
            v-if="canEditRow(classifier)"
            label="Delete"
            confirm-label="Delete"
            icon="i-lucide-trash-2"
            size="xs"
            color="error"
            variant="ghost"
            :aria-label="`Delete ${classifier.name}`"
            :note="isTeamShadowClassifier(classifier, teamId, workspaceClassifierNames) ? 'Rules fall back to the Workspace Classifier.' : undefined"
            :loading="deletingName === classifier.name"
            @confirm="onDelete(classifier)"
          />
        </div>
      </article>
    </div>

    <ClassifierEditorModal
      v-model:open="editorOpen"
      :workspace-id="workspaceId"
      :team-id="teamId"
      :team-name="teamName"
      :mode="editorMode"
      :classifier="editorClassifier"
      @saved="onSaved"
      @after-leave="restoreEditorFocus"
    />

    <ClassifierHistoryModal
      v-model:open="historyOpen"
      :workspace-id="workspaceId"
      :owner-team-id="historyOwnerTeamId"
      :classifier-name="historyClassifierName"
      :owner-label="historyOwnerLabel"
      :can-edit="historyCanEdit"
      @restored="onRestored"
      @after-leave="restoreHistoryFocus"
    />
  </section>
</template>
