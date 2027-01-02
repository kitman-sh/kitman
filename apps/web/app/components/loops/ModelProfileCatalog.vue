<script setup lang="ts">
import type {
  ModelProfile,
  ModelProfileDeletedRuleRef,
  ModelProfileList,
  ModelProfileSaved,
  ModelProfileWarning,
  RunnerModelsList
} from '@kitman/core'
import ModelProfileEditorModal, { type EditorMode } from '~/components/loops/ModelProfileEditorModal.vue'
import ModelProfileHistoryModal from '~/components/loops/ModelProfileHistoryModal.vue'
import { agentMarks } from '~/utils/agent-catalog'
import { kitmanRequest } from '~/utils/browser-request'
import { harnessLabel } from '~/utils/model-routing'
import {
  formatContextWindow,
  isTeamOwnedProfile,
  isTeamShadowProfile,
  modelProfileErrorMessage,
  modelProfileScopeLabel
} from '~/utils/model-profiles'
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
 * - Workspace Profiles require Workspace owner or admin.
 * - Team Profiles require Team content access (any member who can open the Team).
 */
const canEdit = computed(() =>
  props.teamId ? authSession.data.value?.workspaceRole !== undefined : isWorkspaceAdmin(authSession.data.value)
)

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

const workspaceProfilesQuery = useQuery<ModelProfileList>({
  queryKey: computed(() => ['kitman', 'model-profiles', props.workspaceId, '']),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId) && Boolean(props.teamId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest('listModelProfiles', createKitmanClient(apiBaseUrl).listModelProfiles(props.workspaceId), signal)
})

const runnerModelsQuery = useQuery<RunnerModelsList>({
  queryKey: computed(() => ['kitman', 'runner-models', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listRunnerModels',
      createKitmanClient(apiBaseUrl).listRunnerModels(
        props.workspaceId,
        props.teamId ? { teamId: props.teamId } : {}
      ),
      signal
    )
})

const items = computed(() => profilesQuery.data.value?.items ?? [])

const workspaceProfileNames = computed(() => {
  if (!props.teamId) return new Set(items.value.map(item => item.name))

  return new Set((workspaceProfilesQuery.data.value?.items ?? []).map(item => item.name))
})

const marks = computed(() => agentMarks(items.value.map(item => item.name)))

const scopeDescription = computed(() =>
  props.teamId
    ? `Profiles effective for ${props.teamName ? `Team ${props.teamName}` : 'this Team'}. Team Profiles shadow Workspace Profiles of the same name.`
    : 'Profiles owned by the Workspace. Teams inherit these unless they define a Team shadow of the same name.'
)

const warningsByName = ref<Map<string, readonly ModelProfileWarning[]>>(new Map())

const editorOpen = ref(false)

const editorMode = ref<EditorMode>('create')

const editorProfile = shallowRef<ModelProfile | undefined>(undefined)

const editorInvoker = shallowRef<HTMLElement>()

const historyOpen = ref(false)

const historyProfileName = ref('')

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
    warningsByName.value = new Map()
    editorOpen.value = false
    editorProfile.value = undefined
    editorInvoker.value = undefined
    historyOpen.value = false
    historyProfileName.value = ''
    historyOwnerTeamId.value = ''
    historyOwnerLabel.value = ''
    historyInvoker.value = undefined
  }
)

const recordWarnings = (name: string, warnings: readonly ModelProfileWarning[]) => {
  const next = new Map(warningsByName.value)

  if (warnings.length > 0) next.set(name, warnings)
  else next.delete(name)

  warningsByName.value = next
}

const openCreate = (event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editorMode.value = 'create'
  editorProfile.value = undefined
  savedNotice.value = ''
  deleteError.value = ''
  deletedNotice.value = undefined
  editorOpen.value = true
}

const openEdit = (profile: ModelProfile, event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editorMode.value = 'edit'
  editorProfile.value = profile
  savedNotice.value = ''
  deleteError.value = ''
  deletedNotice.value = undefined
  editorOpen.value = true
}

const openOverride = (profile: ModelProfile, event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editorMode.value = 'override'
  editorProfile.value = profile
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
  historyProfileName.value = target.name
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

const ownerTeamIdOf = (profile: ModelProfile) => profile.owner.teamId ?? ''

const ownerLabelOf = (profile: ModelProfile) =>
  isTeamOwnedProfile(profile) ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'

const canEditRow = (profile: ModelProfile) => {
  if (!canEdit.value) return false

  return props.teamId ? isTeamOwnedProfile(profile) : !isTeamOwnedProfile(profile)
}

const canOverrideRow = (profile: ModelProfile) =>
  Boolean(props.teamId) && canEdit.value && !isTeamOwnedProfile(profile)

const historyCanEdit = computed(() => {
  if (!historyOwnerTeamId.value) return isWorkspaceAdmin(authSession.data.value)

  return authSession.data.value?.workspaceRole !== undefined
})

const invalidateProfiles = (workspaceId = props.workspaceId) =>
  queryClient.invalidateQueries({ queryKey: ['kitman', 'model-profiles', workspaceId] })

const onSaved = async (result: { readonly saved: ModelProfileSaved; readonly mode: EditorMode }) => {
  const { saved, mode } = result
  const targetWorkspaceId = saved.profile.owner.workspaceId

  if (targetWorkspaceId !== props.workspaceId || ownerTeamIdOf(saved.profile) !== props.teamId) {
    await invalidateProfiles(targetWorkspaceId)

    return
  }

  recordWarnings(saved.profile.name, saved.warnings)
  savedNotice.value =
    mode === 'edit'
      ? `Updated ${saved.profile.name} (r${saved.profile.revision}).`
      : mode === 'override'
        ? `Created Team shadow ${saved.profile.name} (r${saved.profile.revision}).`
        : `Created ${saved.profile.name} (r${saved.profile.revision}).`

  await invalidateProfiles(targetWorkspaceId)
}

const onRestored = async (saved: ModelProfileSaved) => {
  const targetWorkspaceId = saved.profile.owner.workspaceId
  const savedTeamId = ownerTeamIdOf(saved.profile)

  if (targetWorkspaceId !== props.workspaceId || (savedTeamId !== '' && savedTeamId !== props.teamId)) {
    await invalidateProfiles(targetWorkspaceId)

    return
  }

  recordWarnings(saved.profile.name, saved.warnings)
  deletedNotice.value = undefined
  savedNotice.value = `Restored ${saved.profile.name} as r${saved.profile.revision}.`
  await invalidateProfiles(targetWorkspaceId)
}

const onDelete = async (profile: ModelProfile) => {
  deleteError.value = ''
  deletedNotice.value = undefined
  savedNotice.value = ''
  deletingName.value = profile.name

  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const ownerTeamId = ownerTeamIdOf(profile)
  const ownerLabel = ownerLabelOf(profile)
  const wasTeamShadow = isTeamShadowProfile(profile, targetTeamId, workspaceProfileNames.value)
  const isSameScope = () => props.workspaceId === targetWorkspaceId && props.teamId === targetTeamId

  try {
    const deleted = await kitmanRequest(
      'deleteModelProfile',
      createKitmanClient(apiBaseUrl).deleteModelProfile(
        targetWorkspaceId,
        profile.name,
        ownerTeamId ? { teamId: ownerTeamId } : {}
      )
    )

    if (isSameScope()) {
      recordWarnings(profile.name, [])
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

    await invalidateProfiles(targetWorkspaceId)
  } catch (error) {
    if (isSameScope())
      deleteError.value = modelProfileErrorMessage(error, `Could not delete Model Profile "${profile.name}".`)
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
  <section class="space-y-4" aria-label="Model Profiles">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p class="text-sm text-muted">{{ scopeDescription }}</p>
      <UButton v-if="canEdit" icon="i-lucide-plus" label="New profile" @click="openCreate" />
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
      title="Model Profile could not be deleted"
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
      :title="deletedNotice.isTeamShadow || deletedNotice.shadowedRules ? `Deleted Team shadow ${deletedNotice.name}` : `Deleted Model Profile ${deletedNotice.name}`"
      close
      role="status"
      :actions="[{ label: 'View history', color: 'neutral', variant: 'outline', onClick: openDeletedHistory }]"
      @update:open="deletedNotice = undefined"
    >
      <template #description>
        <template v-if="deletedNotice.shadowedRules">
          <p class="mb-1.5">These Team rules now resolve to the Workspace Profile:</p>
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
      v-if="profilesQuery.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-shield-alert"
      title="Model Profiles failed to load"
      :description="profilesQuery.error.value?.message"
      role="alert"
      :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => profilesQuery.refetch() }]"
    />

    <UAlert
      v-if="teamId && workspaceProfilesQuery.isError.value"
      color="warning"
      variant="soft"
      icon="i-lucide-triangle-alert"
      title="Workspace Profiles failed to load"
      :description="workspaceProfilesQuery.error.value?.message
        ? `${workspaceProfilesQuery.error.value.message} Team shadow badges may be incomplete until it reloads.`
        : 'Team shadow badges may be incomplete until it reloads.'"
      role="alert"
      :actions="[{ label: 'Retry', color: 'warning', variant: 'soft', onClick: () => workspaceProfilesQuery.refetch() }]"
    />

    <div v-if="profilesQuery.isPending.value" class="space-y-3" aria-label="Loading Model Profiles" aria-busy="true">
      <USkeleton v-for="index in 3" :key="index" class="h-24" />
    </div>

    <div
      v-else-if="!profilesQuery.isError.value && items.length === 0"
      class="kitman-empty-ledger"
      role="status"
    >
      <div>
        <UIcon name="i-lucide-sliders-horizontal" />
        <strong>No Model Profiles yet</strong>
        <p>Create a named Harness, model, and optional effort so Agent Rules can reference it.</p>
      </div>
    </div>

    <div
      v-else-if="!profilesQuery.isError.value && items.length > 0"
      id="model-profile-results"
      class="kitman-resource-ledger"
    >
      <article v-for="profile in items" :key="profile.id" class="kitman-resource-row" :data-profile="profile.name">
        <span class="kitman-resource-mark" aria-hidden="true">{{ marks.get(profile.name) }}</span>
        <div class="kitman-resource-copy">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="kitman-resource-title m-0">{{ profile.name }}</h2>
            <UBadge
              :color="isTeamShadowProfile(profile, teamId, workspaceProfileNames) ? 'warning' : 'neutral'"
              variant="subtle"
              size="xs"
            >
              {{ modelProfileScopeLabel(profile, teamId, workspaceProfileNames) }}
            </UBadge>
            <span class="text-xs text-muted">r{{ profile.revision }}</span>
          </div>

          <div class="kitman-resource-facts">
            <span class="kitman-resource-fact">Harness <strong>{{ harnessLabel(profile.harness) }}</strong></span>
            <span class="kitman-resource-fact">Model <strong>{{ profile.model }}</strong></span>
            <span class="kitman-resource-fact">Effort <strong>{{ profile.effort ?? 'Default' }}</strong></span>
            <span v-if="profile.contextWindow !== undefined" class="kitman-resource-fact">
              Context <strong>{{ formatContextWindow(profile.contextWindow) }}</strong>
            </span>
          </div>

          <UAlert
            v-if="warningsByName.get(profile.name)?.length"
            class="mt-3"
            color="warning"
            variant="subtle"
            icon="i-lucide-triangle-alert"
            role="status"
          >
            <template #description>
              <ul class="list-disc space-y-0.5 pl-4">
                <li
                  v-for="(warning, index) in warningsByName.get(profile.name)"
                  :key="`${warning.code}-${index}`"
                >
                  {{ warning.message }}
                </li>
              </ul>
            </template>
          </UAlert>
        </div>

        <div class="kitman-resource-actions">
          <UButton
            v-if="canEditRow(profile)"
            icon="i-lucide-pencil"
            label="Edit"
            size="xs"
            color="neutral"
            variant="outline"
            @click="openEdit(profile, $event)"
          />
          <UButton
            v-if="canOverrideRow(profile)"
            icon="i-lucide-layers"
            label="Override"
            size="xs"
            color="neutral"
            variant="outline"
            @click="openOverride(profile, $event)"
          />
          <UButton
            icon="i-lucide-history"
            label="History"
            size="xs"
            color="neutral"
            variant="ghost"
            @click="openHistory({ name: profile.name, ownerTeamId: ownerTeamIdOf(profile), ownerLabel: ownerLabelOf(profile) }, $event)"
          />
          <CommonConfirmAction
            v-if="canEditRow(profile)"
            label="Delete"
            confirm-label="Delete"
            icon="i-lucide-trash-2"
            size="xs"
            color="error"
            variant="ghost"
            :aria-label="`Delete ${profile.name}`"
            :note="isTeamShadowProfile(profile, teamId, workspaceProfileNames) ? 'Rules fall back to the Workspace Profile.' : undefined"
            :loading="deletingName === profile.name"
            @confirm="onDelete(profile)"
          />
        </div>
      </article>
    </div>

    <ModelProfileEditorModal
      v-model:open="editorOpen"
      :workspace-id="workspaceId"
      :team-id="teamId"
      :team-name="teamName"
      :mode="editorMode"
      :profile="editorProfile"
      :runner-models="runnerModelsQuery.data.value"
      :runner-models-pending="runnerModelsQuery.isPending.value"
      @saved="onSaved"
      @after-leave="restoreEditorFocus"
    />

    <ModelProfileHistoryModal
      v-model:open="historyOpen"
      :workspace-id="workspaceId"
      :owner-team-id="historyOwnerTeamId"
      :profile-name="historyProfileName"
      :owner-label="historyOwnerLabel"
      :can-edit="historyCanEdit"
      @restored="onRestored"
      @after-leave="restoreHistoryFocus"
    />
  </section>
</template>
