<script setup lang="ts">
import type { ModelProfile, ModelProfileSaved, ModelProfileWarning, RunnerModelsList } from '@kitman/core'
import { antigravityRejectsEffort } from '@kitman/core/browser'
import { kitmanRequest } from '~/utils/browser-request'
import { harnessLabel } from '~/utils/model-routing'
import {
  draftFromModelProfile,
  effortOptions,
  emptyModelProfileDraft,
  formatContextWindow,
  harnessOptions,
  harnessUnknownRunners,
  isSameDraft,
  modelOptionsForHarness,
  modelProfileErrorMessage,
  NoEffortOption,
  toModelProfileCreatePayload,
  toModelProfileUpdatePayload,
  validateModelProfileDraft,
  type ModelProfileDraft,
  type ModelProfileFieldErrors
} from '~/utils/model-profiles'

export type EditorMode = 'create' | 'edit' | 'override'

const props = defineProps<{
  workspaceId: string
  /** Owner Team id for creating/editing a Team Profile, or empty string for the Workspace Profile. */
  teamId: string
  teamName?: string | undefined
  mode: EditorMode
  profile?: ModelProfile | undefined
  runnerModels?: RunnerModelsList | undefined
  runnerModelsPending?: boolean
}>()

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  saved: [result: { readonly saved: ModelProfileSaved; readonly mode: EditorMode }]
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const draft = reactive<ModelProfileDraft>(emptyModelProfileDraft())

const initialDraft = ref<ModelProfileDraft>(emptyModelProfileDraft())

const submitted = ref(false)

const saving = ref(false)

const saveError = ref('')

const savedWarnings = ref<readonly ModelProfileWarning[]>([])

const activeProfile = shallowRef<ModelProfile | undefined>(undefined)

const effectiveMode = computed<EditorMode>(() => (activeProfile.value && props.mode !== 'edit' ? 'edit' : props.mode))

const isNew = computed(() => effectiveMode.value === 'create' || effectiveMode.value === 'override')

const requireName = computed(() => effectiveMode.value === 'create')

const ownerLabel = computed(() => (props.teamId ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'))

const dialogTitle = computed(() => {
  if (effectiveMode.value === 'edit') return `Edit ${activeProfile.value?.name ?? props.profile?.name ?? 'Model Profile'}`

  if (effectiveMode.value === 'override') return `Override ${props.profile?.name ?? 'Model Profile'} for ${ownerLabel.value}`

  return 'New Model Profile'
})

const dialogDescription = computed(() => {
  if (effectiveMode.value === 'override')
    return `Create a Team shadow Profile for ${ownerLabel.value}. It overrides the Workspace Profile of the same name.`

  if (effectiveMode.value === 'edit') return `Saving writes a new revision for ${ownerLabel.value}.`

  return `Create a named Harness, model, and optional effort for ${ownerLabel.value}.`
})

const fieldErrors = computed<ModelProfileFieldErrors>(() =>
  submitted.value ? validateModelProfileDraft(draft, { requireName: requireName.value }) : {}
)

const dirty = computed(() => !isSameDraft(draft, initialDraft.value))

const closeAttempted = ref(false)

const modelMenuOpen = ref(false)

watch(dirty, value => {
  if (!value) closeAttempted.value = false
})

const modelOptions = computed(() => [...modelOptionsForHarness(props.runnerModels, draft.harness)])

const selectedListedModel = computed(() => modelOptions.value.find(option => option.id === draft.model.trim()))

const unknownRunners = computed(() => harnessUnknownRunners(props.runnerModels, draft.harness))

const effortUnsupportedHint = computed(() =>
  antigravityRejectsEffort(draft.harness, draft.model.trim())
    ? 'Antigravity does not accept a separate effort flag for this model id.'
    : undefined
)

const contextWindowHelp = computed(() => {
  const listed = selectedListedModel.value?.contextWindow

  if (listed !== undefined) return `Listed model reports ${formatContextWindow(listed)} tokens.`

  return 'Optional maximum context window in tokens.'
})

const modelHelp = computed(() => {
  if (unknownRunners.value.length > 0) {
    const names = unknownRunners.value.map(runner => runner.name).join(', ')

    return `Pick a model listed by online Runners or type any id. Model list is unknown on ${names}.`
  }

  if (modelOptions.value.length === 0)
    return `No online Runner currently lists models for ${harnessLabel(draft.harness)}. You can still type a model id.`

  return 'Pick a model listed by online Runners, or type a model id that is not listed.'
})

const resetForm = () => {
  const next = props.profile ? draftFromModelProfile(props.profile) : emptyModelProfileDraft()

  Object.assign(draft, next)
  initialDraft.value = { ...next }
  submitted.value = false
  saving.value = false
  saveError.value = ''
  savedWarnings.value = []
  activeProfile.value = props.mode === 'edit' ? props.profile : undefined
  closeAttempted.value = false
  modelMenuOpen.value = false
}

watch(
  open,
  isOpen => {
    if (isOpen) resetForm()
  },
  { immediate: true }
)

const requestClose = () => {
  if (saving.value) return

  if (dirty.value && !closeAttempted.value) {
    closeAttempted.value = true

    return
  }

  open.value = false
}

const onSubmit = async () => {
  submitted.value = true
  saveError.value = ''

  const errors = validateModelProfileDraft(draft, { requireName: requireName.value })

  if (Object.keys(errors).length > 0) return

  saving.value = true

  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const isSameScope = () => props.workspaceId === targetWorkspaceId && props.teamId === targetTeamId

  try {
    const client = createKitmanClient(apiBaseUrl)
    const ownerTeamId = targetTeamId || undefined
    const targetMode = effectiveMode.value

    const saved =
      targetMode === 'edit'
        ? await kitmanRequest(
            'updateModelProfile',
            client.updateModelProfile(
              targetWorkspaceId,
              activeProfile.value?.name ?? draft.name.trim(),
              toModelProfileUpdatePayload(draft, ownerTeamId)
            )
          )
        : await kitmanRequest(
            'createModelProfile',
            client.createModelProfile(targetWorkspaceId, toModelProfileCreatePayload(draft, ownerTeamId))
          )

    if (!isSameScope()) return

    const nextDraft = draftFromModelProfile(saved.profile)

    Object.assign(draft, nextDraft)
    initialDraft.value = { ...nextDraft }
    submitted.value = false
    closeAttempted.value = false
    emit('saved', { saved, mode: targetMode })

    if (saved.warnings.length > 0) {
      activeProfile.value = saved.profile
      savedWarnings.value = saved.warnings

      return
    }

    open.value = false
  } catch (error) {
    if (isSameScope()) saveError.value = modelProfileErrorMessage(error, 'Could not save the Model Profile.')
  } finally {
    if (isSameScope()) saving.value = false
  }
}

const onUseCustomModel = (value: string) => {
  draft.model = value
  modelMenuOpen.value = false
}

const clearEffortIfNeeded = (value: string | undefined) => {
  if (value === undefined || value === '') draft.effort = NoEffortOption
}
</script>

<template>
  <UModal
    :open="open"
    :title="dialogTitle"
    :description="dialogDescription"
    :dismissible="false"
    :ui="{ content: 'w-full sm:max-w-xl', footer: 'justify-end gap-2' }"
    @update:open="value => { if (!value) requestClose() }"
    @close:prevent="requestClose"
    @after:leave="emit('afterLeave')"
  >
    <template #body>
      <form id="model-profile-form" class="space-y-4" novalidate @submit.prevent="onSubmit">
        <UAlert
          v-if="saveError"
          color="error"
          variant="soft"
          icon="i-lucide-triangle-alert"
          title="Model Profile could not be saved"
          :description="saveError"
          role="alert"
        />

        <UAlert
          v-if="savedWarnings.length > 0"
          color="warning"
          variant="soft"
          icon="i-lucide-triangle-alert"
          :title="savedWarnings.length === 1 ? 'Profile saved with a warning' : 'Profile saved with warnings'"
          role="status"
        >
          <template #description>
            <p v-if="activeProfile" class="mb-1.5">
              Saved <strong>{{ activeProfile.name }}</strong> (r{{ activeProfile.revision }}).
            </p>
            <ul class="list-disc space-y-1 pl-4">
              <li v-for="(warning, index) in savedWarnings" :key="`${warning.code}-${index}`">{{ warning.message }}</li>
            </ul>
          </template>
        </UAlert>

        <UAlert
          v-if="closeAttempted && dirty"
          color="warning"
          variant="subtle"
          icon="i-lucide-pencil-line"
          title="Unsaved changes"
          description="Save them, or close again to discard them."
          role="alert"
        />

        <UFormField
          label="Name"
          name="name"
          :required="requireName"
          :help="requireName ? 'Lowercase slug unique to this Owner (e.g. opus, code-review).' : 'Profile names cannot be changed after creation.'"
          :error="fieldErrors.name"
        >
          <UInput
            id="model-profile-name"
            v-model="draft.name"
            :disabled="!requireName"
            :autofocus="requireName"
            placeholder="e.g. opus"
            autocomplete="off"
            class="w-full"
          />
          <template #error="{ error }"><span v-if="error" role="alert">{{ error }}</span></template>
        </UFormField>

        <UFormField label="Harness" name="harness" required :error="fieldErrors.harness">
          <USelect
            id="model-profile-harness"
            v-model="draft.harness"
            :items="harnessOptions"
            class="w-full"
          />
          <template #error="{ error }"><span v-if="error" role="alert">{{ error }}</span></template>
        </UFormField>

        <UFormField
          label="Model"
          name="model"
          required
          :help="modelHelp"
          :error="fieldErrors.model"
        >
          <UInputMenu
            id="model-profile-model"
            v-model="draft.model"
            v-model:open="modelMenuOpen"
            mode="autocomplete"
            :items="modelOptions"
            value-key="id"
            label-key="id"
            description-key="description"
            :filter-fields="['id', 'label']"
            :create-item="{ when: 'always', position: 'top' }"
            :loading="runnerModelsPending"
            placeholder="Select or type a model id"
            class="w-full"
            @create="onUseCustomModel"
          >
            <template #create-item-label="{ item }">Use "{{ item }}"</template>
          </UInputMenu>
          <template #error="{ error }"><span v-if="error" role="alert">{{ error }}</span></template>
        </UFormField>

        <div class="grid gap-4 sm:grid-cols-2">
          <UFormField
            label="Effort"
            name="effort"
            hint="Optional"
            :help="effortUnsupportedHint"
            :error="fieldErrors.effort"
          >
            <USelect
              id="model-profile-effort"
              v-model="draft.effort"
              :items="[...effortOptions]"
              class="w-full"
              @update:model-value="clearEffortIfNeeded"
            />
            <template #error="{ error }"><span v-if="error" role="alert">{{ error }}</span></template>
          </UFormField>

          <UFormField
            label="Context window"
            name="contextWindow"
            hint="Optional"
            :help="contextWindowHelp"
            :error="fieldErrors.contextWindow"
          >
            <UInput
              id="model-profile-context-window"
              v-model="draft.contextWindow"
              type="number"
              min="1"
              step="1"
              inputmode="numeric"
              placeholder="e.g. 200000"
              class="w-full"
            />
            <template #error="{ error }"><span v-if="error" role="alert">{{ error }}</span></template>
          </UFormField>
        </div>
      </form>
    </template>

    <template #footer>
      <UButton
        :label="savedWarnings.length > 0 && !dirty ? 'Done' : 'Cancel'"
        color="neutral"
        variant="outline"
        :disabled="saving"
        :title="saving ? 'Wait until the Model Profile is saved' : undefined"
        @click="requestClose"
      />
      <UButton
        type="submit"
        form="model-profile-form"
        :label="isNew ? 'Save profile' : 'Save changes'"
        :loading="saving"
      />
    </template>
  </UModal>
</template>
