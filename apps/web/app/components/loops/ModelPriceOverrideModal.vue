<script setup lang="ts">
import type { ModelPriceShow, ModelPriceTokenClass, ModelProfile } from '@kitman/core'
import { kitmanRequest } from '~/utils/browser-request'
import {
  draftFromPriceTarget,
  emptyModelPriceDraft,
  formatUsdPerMillion,
  isSamePriceDraft,
  modelPriceErrorMessage,
  modelPriceTokenClasses,
  modelPriceTokenClassLabel,
  toModelPriceOverridePayload,
  validateModelPriceDraft,
  type ModelPriceDraft,
  type ModelPriceFieldErrors,
  type ModelPriceTarget
} from '~/utils/model-prices'

const props = defineProps<{
  workspaceId: string
  /** Owner Team id for saving a Team override, or empty string for the Workspace override. */
  teamId: string
  teamName?: string | undefined
  target?: ModelPriceTarget | undefined
  profiles?: readonly ModelProfile[] | undefined
}>()

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  saved: [result: { readonly show: ModelPriceShow; readonly workspaceId: string; readonly teamId: string }]
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const draft = reactive<ModelPriceDraft>(emptyModelPriceDraft())

const initialDraft = ref<ModelPriceDraft>(emptyModelPriceDraft())

const submitted = ref(false)

const saving = ref(false)

const saveError = ref('')

const closeAttempted = ref(false)

const targetEpoch = ref(0)

const isLockedTarget = computed(() => props.target !== undefined)

const ownerLabel = computed(() =>
  props.teamId ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'
)

const dialogTitle = computed(() => {
  if (!props.target) return `New price override`

  const subject = props.target.profile ? `Profile ${props.target.profile}` : props.target.model

  return props.target.override ? `Edit price override for ${subject}` : `Override price for ${subject}`
})

const dialogDescription = computed(
  () =>
    `Set USD per 1M tokens for ${ownerLabel.value}. Leave a field empty to clear it and inherit from the next layer. 0 is allowed (for example, subscriptions).`
)

const fieldErrors = computed<ModelPriceFieldErrors>(() => (submitted.value ? validateModelPriceDraft(draft) : {}))

const dirty = computed(() => !isSamePriceDraft(draft, initialDraft.value))

watch(dirty, value => {
  if (!value) closeAttempted.value = false
})

const resetForm = () => {
  const next = draftFromPriceTarget(props.target)

  Object.assign(draft, next)
  initialDraft.value = { ...next }
  submitted.value = false
  saving.value = false
  saveError.value = ''
  closeAttempted.value = false
}

watch(
  () => [open.value, props.workspaceId, props.teamId, props.target] as const,
  ([isOpen], previous) => {
    const contextChanged =
      previous !== undefined &&
      (previous[1] !== props.workspaceId ||
        previous[2] !== props.teamId ||
        (isOpen && previous[3] !== props.target))

    if (contextChanged) targetEpoch.value += 1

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

const fieldHelp = (tokenClass: ModelPriceTokenClass): string => {
  const inheritedValue = props.target?.inherited?.[tokenClass]

  if (inheritedValue !== undefined) {
    return `Leave empty to inherit (${formatUsdPerMillion(inheritedValue)} / 1M).`
  }

  return 'Leave empty to inherit from the next layer.'
}

const clearField = (tokenClass: ModelPriceTokenClass) => {
  draft[tokenClass] = ''
}

const hasFieldValue = (tokenClass: ModelPriceTokenClass): boolean => {
  const raw = draft[tokenClass]

  return raw !== undefined && raw !== null && String(raw).trim().length > 0
}

const onProfileInput = () => {
  if (isLockedTarget.value) return

  const match = props.profiles?.find(item => item.name === draft.profile.trim())

  if (!match) return

  if (draft.model.trim().length === 0) draft.model = match.model

  if (draft.harness.trim().length === 0) draft.harness = match.harness
}

const onSubmit = async () => {
  submitted.value = true
  saveError.value = ''

  const errors = validateModelPriceDraft(draft)

  if (Object.keys(errors).length > 0) return

  saving.value = true

  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const submitEpoch = targetEpoch.value
  const model = draft.model.trim()

  const isSameScope = () =>
    props.workspaceId === targetWorkspaceId && props.teamId === targetTeamId && targetEpoch.value === submitEpoch

  try {
    const payload = toModelPriceOverridePayload(draft, targetTeamId || undefined)

    const show = await kitmanRequest(
      'overrideModelPrice',
      createKitmanClient(apiBaseUrl).overrideModelPrice(targetWorkspaceId, model, payload)
    )

    if (!isSameScope()) {
      emit('saved', { show, workspaceId: targetWorkspaceId, teamId: targetTeamId })

      return
    }

    const nextDraft: ModelPriceDraft = { ...draft }

    initialDraft.value = nextDraft
    submitted.value = false
    closeAttempted.value = false
    emit('saved', { show, workspaceId: targetWorkspaceId, teamId: targetTeamId })
    open.value = false
  } catch (error) {
    if (isSameScope()) saveError.value = modelPriceErrorMessage(error, 'Could not save the price override.')
  } finally {
    if (isSameScope()) saving.value = false
  }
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
      <form id="model-price-override-form" class="space-y-4" novalidate @submit.prevent="onSubmit">
        <UAlert
          v-if="saveError"
          color="error"
          variant="soft"
          icon="i-lucide-triangle-alert"
          title="Price override could not be saved"
          :description="saveError"
          role="alert"
        />

        <UAlert
          v-if="fieldErrors.form"
          color="error"
          variant="soft"
          icon="i-lucide-triangle-alert"
          :description="fieldErrors.form"
          role="alert"
        />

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
          label="Model"
          name="model"
          required
          :help="isLockedTarget ? 'Target model for this override.' : 'Canonical model id or alias (e.g. opus, gpt-6.3-astra).'"
          :error="fieldErrors.model"
        >
          <UInput
            id="model-price-model"
            v-model="draft.model"
            :disabled="isLockedTarget"
            :autofocus="!isLockedTarget"
            placeholder="e.g. opus"
            autocomplete="off"
            class="w-full"
          />
          <template v-if="fieldErrors.model" #error="{ error }"><span role="alert">{{ error }}</span></template>
        </UFormField>

        <div class="grid gap-4 sm:grid-cols-2">
          <UFormField
            label="Harness"
            name="harness"
            hint="Optional"
            help="Leave empty to apply across all harnesses."
            :error="fieldErrors.harness"
          >
            <UInput
              id="model-price-harness"
              v-model="draft.harness"
              :disabled="isLockedTarget"
              placeholder="e.g. claude"
              autocomplete="off"
              class="w-full"
            />
            <template v-if="fieldErrors.harness" #error="{ error }"><span role="alert">{{ error }}</span></template>
          </UFormField>

          <UFormField
            label="Profile"
            name="profile"
            hint="Optional"
            help="Leave empty for a model-level override."
            :error="fieldErrors.profile"
          >
            <UInput
              id="model-price-profile"
              v-model="draft.profile"
              :disabled="isLockedTarget"
              list="model-price-profile-options"
              placeholder="e.g. opus"
              autocomplete="off"
              class="w-full"
              @change="onProfileInput"
            />
            <datalist id="model-price-profile-options">
              <option v-for="item in profiles ?? []" :key="item.id" :value="item.name" />
            </datalist>
            <template v-if="fieldErrors.profile" #error="{ error }"><span role="alert">{{ error }}</span></template>
          </UFormField>
        </div>

        <div class="grid gap-4 sm:grid-cols-3">
          <UFormField
            v-for="tokenClass in modelPriceTokenClasses"
            :key="tokenClass"
            :label="`${modelPriceTokenClassLabel(tokenClass)} ($ / 1M)`"
            :name="tokenClass"
            :help="fieldHelp(tokenClass)"
            :error="fieldErrors[tokenClass]"
          >
            <div class="flex items-center gap-1.5">
              <UInput
                :id="`model-price-${tokenClass}`"
                v-model="draft[tokenClass]"
                type="number"
                min="0"
                step="any"
                inputmode="decimal"
                placeholder="Inherits"
                autocomplete="off"
                class="w-full"
              />
              <UButton
                v-if="hasFieldValue(tokenClass)"
                icon="i-lucide-x"
                color="neutral"
                variant="ghost"
                size="xs"
                :aria-label="`Clear ${modelPriceTokenClassLabel(tokenClass)} override`"
                :title="`Clear ${modelPriceTokenClassLabel(tokenClass)} override so it inherits`"
                @click="clearField(tokenClass)"
              />
            </div>
            <template v-if="fieldErrors[tokenClass]" #error="{ error }"><span role="alert">{{ error }}</span></template>
          </UFormField>
        </div>
      </form>
    </template>

    <template #footer>
      <UButton
        label="Cancel"
        color="neutral"
        variant="outline"
        :disabled="saving"
        :title="saving ? 'Wait until the price override is saved' : undefined"
        @click="requestClose"
      />
      <UButton
        type="submit"
        form="model-price-override-form"
        label="Save override"
        :loading="saving"
      />
    </template>
  </UModal>
</template>
