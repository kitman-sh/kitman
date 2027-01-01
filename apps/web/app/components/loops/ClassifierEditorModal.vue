<script setup lang="ts">
import type { Classifier, ClassifierCardinality, ClassifierModelInput, ClassifierModelMode } from '@kitman/core'
import { ClassifierFactCatalogue } from '@kitman/core/browser'
import FactPredicateBuilder from '~/components/loops/FactPredicateBuilder.vue'
import { kitmanRequest } from '~/utils/browser-request'
import {
  classifierCardinalityOptions,
  classifierDefinedTagNames,
  classifierErrorMessage,
  classifierModelInputOptions,
  classifierModelModeOptions,
  ClassifierShadowSkippedNotice,
  draftFromClassifier,
  emptyClassifierDraft,
  emptyClassifierModelStageDraft,
  emptyClassifierStaticEntryDraft,
  emptyClassifierTagDraft,
  ExperimentErrorRateHelp,
  normalizeClassifierModelInputs,
  toClassifierCreatePayload,
  toClassifierUpdatePayload,
  validateClassifierDraft,
  type ClassifierDraft,
  type ClassifierFieldErrors,
  type ClassifierStaticEntryDraft
} from '~/utils/classifiers'

export type ClassifierEditorMode = 'create' | 'edit' | 'override'

const props = defineProps<{
  workspaceId: string
  teamId: string
  teamName?: string | undefined
  mode: ClassifierEditorMode
  classifier?: Classifier | undefined
  toollessWarning?: string | undefined
}>()

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  saved: [result: { readonly classifier: Classifier; readonly mode: ClassifierEditorMode }]
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const queryClient = useQueryClient()

let activeSubmitId = 0

const draft = reactive<ClassifierDraft>(emptyClassifierDraft())

const fieldErrors = ref<ClassifierFieldErrors>({})

const submitError = ref('')

const saving = ref(false)

const originalModelInputsKey = ref<string | undefined>(undefined)

const originalModelMode = ref<ClassifierModelMode | undefined>(undefined)

const resetToShadowOnInputChange = ref(false)

const modelInputsKey = (inputs: readonly ClassifierModelInput[]): string =>
  normalizeClassifierModelInputs(inputs).join(',')

const ownerLabel = computed(() =>
  props.teamId ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'
)

const modalTitle = computed(() => {
  if (props.mode === 'edit') return `Edit Classifier ${props.classifier?.name ?? ''}`.trim()

  if (props.mode === 'override') return `Override Classifier ${props.classifier?.name ?? ''}`.trim()

  return 'New Classifier'
})

const modalDescription = computed(() => {
  if (props.mode === 'edit') return `Update this Classifier for ${ownerLabel.value}. Saves a new revision.`

  if (props.mode === 'override')
    return `Create a Team shadow in ${ownerLabel.value} that overrides the Workspace Classifier.`

  return `Map platform and work Facts to a closed set of tags for ${ownerLabel.value}.`
})

const submitLabel = computed(() => {
  if (props.mode === 'edit') return 'Save Classifier'

  if (props.mode === 'override') return 'Create Team shadow'

  return 'Create Classifier'
})

const nameLocked = computed(() => props.mode === 'edit' || props.mode === 'override')

const tagNames = computed(() => classifierDefinedTagNames(draft))

const resetFromProps = () => {
  const next = props.classifier ? draftFromClassifier(props.classifier) : emptyClassifierDraft()

  draft.name = next.name
  draft.description = next.description
  draft.cardinality = next.cardinality
  draft.humanStage = next.humanStage
  draft.tags = next.tags
  draft.staticEntries = next.staticEntries
  draft.modelStage = next.modelStage
  originalModelInputsKey.value =
    next.modelStage === undefined ? undefined : modelInputsKey(next.modelStage.inputs)
  originalModelMode.value = next.modelStage?.mode
  resetToShadowOnInputChange.value = false
  fieldErrors.value = {}
  submitError.value = ''
  saving.value = false
}

watch(
  () => [open.value, props.workspaceId, props.teamId, props.mode, props.classifier?.id] as const,
  ([isOpen]) => {
    activeSubmitId += 1
    saving.value = false

    if (isOpen) resetFromProps()
  },
  { immediate: true }
)

const onCardinalityChange = (event: Event) => {
  if (!(event.target instanceof HTMLSelectElement)) return
  const next: ClassifierCardinality = event.target.value === 'many' ? 'many' : 'one'

  if (next === draft.cardinality) return
  draft.cardinality = next

  if (next === 'one') {
    for (const entry of draft.staticEntries) {
      if (entry.tags.length > 1) entry.tags = entry.tags.slice(0, 1)
    }
  }
}

const addTag = () => {
  draft.tags.push(emptyClassifierTagDraft())
}

const removeTag = (index: number) => {
  const removed = draft.tags[index]?.name.trim()

  draft.tags.splice(index, 1)

  if (removed && !classifierDefinedTagNames(draft).includes(removed)) {
    for (const entry of draft.staticEntries) {
      entry.tags = entry.tags.filter(tag => tag !== removed)
    }
  }
}

const addStaticEntry = () => {
  const entry = emptyClassifierStaticEntryDraft()
  const firstTag = tagNames.value[0]

  if (firstTag) entry.tags = [firstTag]
  draft.staticEntries.push(entry)
}

const removeStaticEntry = (index: number) => {
  draft.staticEntries.splice(index, 1)
}

const moveStaticEntry = (index: number, delta: -1 | 1) => {
  const target = index + delta

  if (target < 0 || target >= draft.staticEntries.length) return
  const next = [...draft.staticEntries]
  const [moved] = next.splice(index, 1)

  if (!moved) return
  next.splice(target, 0, moved)
  draft.staticEntries = next
}

const setSingleEntryTag = (entry: ClassifierStaticEntryDraft, event: Event) => {
  if (event.target instanceof HTMLSelectElement) {
    entry.tags = event.target.value ? [event.target.value] : []
  }
}

const toggleManyEntryTag = (entry: ClassifierStaticEntryDraft, tagName: string, event: Event) => {
  const checked = event.target instanceof HTMLInputElement ? event.target.checked : false

  if (checked) {
    if (!entry.tags.includes(tagName)) entry.tags = [...entry.tags, tagName]
  } else {
    entry.tags = entry.tags.filter(item => item !== tagName)
  }
}

const addModelStage = () => {
  if (draft.modelStage !== undefined) return
  draft.modelStage = emptyClassifierModelStageDraft()

  if (fieldErrors.value.modelStage || fieldErrors.value.agreementErrorRate)
    fieldErrors.value = { ...fieldErrors.value, modelStage: undefined, agreementErrorRate: undefined }
}

const removeModelStage = () => {
  draft.modelStage = undefined

  if (fieldErrors.value.modelStage || fieldErrors.value.agreementErrorRate)
    fieldErrors.value = { ...fieldErrors.value, modelStage: undefined, agreementErrorRate: undefined }
}

const onModelModeChange = (event: Event) => {
  if (!(event.target instanceof HTMLSelectElement) || draft.modelStage === undefined) return
  const next: ClassifierModelMode = event.target.value === 'live' ? 'live' : 'shadow'

  draft.modelStage.mode = next
}

const toggleModelInput = (input: ClassifierModelInput, event: Event) => {
  if (draft.modelStage === undefined) return
  const checked = event.target instanceof HTMLInputElement ? event.target.checked : false

  const nextInputs = checked
    ? normalizeClassifierModelInputs([...draft.modelStage.inputs, input])
    : draft.modelStage.inputs.filter(item => item !== input)

  draft.modelStage.inputs = nextInputs

  if (
    originalModelMode.value === 'live' &&
    originalModelInputsKey.value !== undefined &&
    modelInputsKey(nextInputs) !== originalModelInputsKey.value &&
    draft.modelStage.mode === 'live'
  ) {
    draft.modelStage.mode = 'shadow'
    resetToShadowOnInputChange.value = true
  }

  if (draft.modelStage.inputs.length > 0 && fieldErrors.value.modelStage) {
    fieldErrors.value = { ...fieldErrors.value, modelStage: undefined }
  }
}

const activeModelModeDescription = computed(
  () => classifierModelModeOptions.find(option => option.value === draft.modelStage?.mode)?.description
)

const onSubmit = async () => {
  if (saving.value) return

  fieldErrors.value = validateClassifierDraft(draft, { requireName: props.mode === 'create' })
  submitError.value = ''

  if (Object.keys(fieldErrors.value).length > 0) return

  saving.value = true
  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const targetMode = props.mode
  const targetName = props.classifier?.name ?? draft.name.trim()
  const submitId = ++activeSubmitId

  const isSameTarget = () =>
    submitId === activeSubmitId &&
    open.value &&
    props.workspaceId === targetWorkspaceId &&
    props.teamId === targetTeamId &&
    props.mode === targetMode

  try {
    const client = createKitmanClient(apiBaseUrl)

    const saved =
      targetMode === 'edit'
        ? await kitmanRequest(
            'updateClassifier',
            client.updateClassifier(targetWorkspaceId, targetName, toClassifierUpdatePayload(draft, targetTeamId || undefined))
          )
        : await kitmanRequest(
            'createClassifier',
            client.createClassifier(targetWorkspaceId, toClassifierCreatePayload(draft, targetTeamId || undefined))
          )

    if (!isSameTarget()) {
      await queryClient.invalidateQueries({ queryKey: ['kitman', 'classifiers', targetWorkspaceId] })

      return
    }

    emit('saved', { classifier: saved, mode: targetMode })
    open.value = false
  } catch (error) {
    if (isSameTarget()) submitError.value = classifierErrorMessage(error, 'Could not save Classifier.')
  } finally {
    if (isSameTarget()) saving.value = false
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="modalTitle"
    :description="modalDescription"
    :ui="{ content: 'w-full sm:max-w-3xl', footer: 'justify-end' }"
    @after:leave="emit('afterLeave')"
  >
    <template #body>
      <form id="classifier-editor-form" class="space-y-5" novalidate @submit.prevent="onSubmit">
        <UAlert
          v-if="submitError"
          color="error"
          variant="soft"
          icon="i-lucide-triangle-alert"
          title="Could not save Classifier"
          :description="submitError"
          role="alert"
        />

        <div class="grid gap-3 sm:grid-cols-2">
          <UFormField label="Name" description="Lowercase slug used as tag.<name>." :error="fieldErrors.name">
            <UInput
              v-model="draft.name"
              aria-label="Classifier name"
              placeholder="e.g. area"
              :disabled="nameLocked"
              :title="nameLocked ? 'Name cannot be changed on an existing Classifier' : undefined"
              class="w-full"
            />
          </UFormField>

          <UFormField label="Cardinality" description="Whether a Task gets one tag or many tags.">
            <select
              :value="draft.cardinality"
              aria-label="Cardinality"
              class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
              @change="onCardinalityChange"
            >
              <option v-for="option in classifierCardinalityOptions" :key="option.value" :value="option.value">
                {{ option.label }} ({{ option.value }})
              </option>
            </select>
          </UFormField>
        </div>

        <UFormField label="Description" description="Explains what this Classifier tags." :error="fieldErrors.description">
          <UInput
            v-model="draft.description"
            aria-label="Description"
            placeholder="e.g. Primary product area touched by the change."
            class="w-full"
          />
        </UFormField>

        <fieldset class="space-y-3 border-t border-default pt-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <legend class="text-sm font-semibold text-highlighted">Tag set</legend>
            <UButton
              type="button"
              icon="i-lucide-plus"
              label="Add tag"
              size="xs"
              color="neutral"
              variant="outline"
              @click="addTag"
            />
          </div>

          <p v-if="fieldErrors.tags" class="text-xs text-error" role="alert">{{ fieldErrors.tags }}</p>

          <div v-for="(tag, index) in draft.tags" :key="tag.key" class="flex flex-wrap items-start gap-2">
            <UInput
              v-model="tag.name"
              :aria-label="`Tag ${index + 1} name`"
              placeholder="e.g. frontend"
              size="sm"
              class="w-40"
            />
            <UInput
              v-model="tag.description"
              :aria-label="`Tag ${index + 1} description`"
              placeholder="One-line description"
              size="sm"
              class="min-w-48 flex-1"
            />
            <UButton
              type="button"
              icon="i-lucide-x"
              :aria-label="`Remove tag ${index + 1}`"
              size="xs"
              color="neutral"
              variant="ghost"
              :disabled="draft.tags.length <= 1"
              :title="draft.tags.length <= 1 ? 'At least one tag is required' : undefined"
              @click="removeTag(index)"
            />
          </div>
        </fieldset>

        <fieldset class="space-y-3 border-t border-default pt-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <legend class="text-sm font-semibold text-highlighted">Static entries</legend>
              <p class="text-xs text-muted">
                Structured Fact conditions evaluated in order (no regular expressions, and no <code>tag.*</code> Facts).
                <span v-if="draft.cardinality === 'one'">First matching entry wins.</span>
                <span v-else>All matching entries contribute tags.</span>
              </p>
            </div>
            <UButton
              type="button"
              icon="i-lucide-plus"
              label="Add entry"
              size="xs"
              color="neutral"
              variant="outline"
              @click="addStaticEntry"
            />
          </div>

          <label class="inline-flex items-center gap-2 text-xs text-muted">
            <input v-model="draft.humanStage" type="checkbox" aria-label="Check human Task labels first" class="rounded border-default" />
            Check human Task labels (<code>{{ draft.name.trim() || 'name' }}:&lt;tag&gt;</code>) before static entries
          </label>

          <p v-if="fieldErrors.staticEntries" class="text-xs text-error" role="alert">{{ fieldErrors.staticEntries }}</p>

          <p v-if="draft.staticEntries.length === 0" class="text-xs text-muted">
            No static entries yet. Only human Task labels will tag work until you add an entry.
          </p>

          <div
            v-for="(entry, index) in draft.staticEntries"
            :key="entry.key"
            class="space-y-3 rounded-md border border-default p-3"
            :data-static-entry="index"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-semibold text-highlighted">Entry #{{ index + 1 }}</span>
              <div class="flex items-center gap-1">
                <UButton
                  v-if="draft.staticEntries.length > 1"
                  type="button"
                  icon="i-lucide-arrow-up"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  :aria-label="`Move entry ${index + 1} up`"
                  :disabled="index === 0"
                  :title="index === 0 ? 'Already first' : `Move entry ${index + 1} up`"
                  @click="moveStaticEntry(index, -1)"
                />
                <UButton
                  v-if="draft.staticEntries.length > 1"
                  type="button"
                  icon="i-lucide-arrow-down"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  :aria-label="`Move entry ${index + 1} down`"
                  :disabled="index === draft.staticEntries.length - 1"
                  :title="index === draft.staticEntries.length - 1 ? 'Already last' : `Move entry ${index + 1} down`"
                  @click="moveStaticEntry(index, 1)"
                />
                <UButton
                  type="button"
                  icon="i-lucide-x"
                  :aria-label="`Remove entry ${index + 1}`"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  @click="removeStaticEntry(index)"
                />
              </div>
            </div>

            <FactPredicateBuilder
              v-model="entry.when"
              :catalogue="ClassifierFactCatalogue"
              :label="`Entry ${index + 1} when`"
              :id-prefix="`clf-entry-${index}`"
              :error="fieldErrors.entryErrors?.[entry.key]"
            />

            <div class="flex flex-wrap items-center gap-3">
              <template v-if="draft.cardinality === 'one'">
                <label :for="`entry-tag-${entry.key}`" class="text-xs font-medium text-highlighted">Assign tag</label>
                <select
                  :id="`entry-tag-${entry.key}`"
                  :value="entry.tags[0] ?? ''"
                  :aria-label="`Entry ${index + 1} tag`"
                  class="min-w-40 rounded-md border border-default bg-default px-2.5 py-1.5 text-xs text-default"
                  @change="setSingleEntryTag(entry, $event)"
                >
                  <option value="" disabled>Select a tag</option>
                  <option v-for="tagName in tagNames" :key="tagName" :value="tagName">
                    {{ tagName }}
                  </option>
                </select>
              </template>

              <template v-else>
                <span class="text-xs font-medium text-highlighted">Assign tags</span>
                <div class="flex flex-wrap gap-1.5" role="group" :aria-label="`Entry ${index + 1} tags`">
                  <label
                    v-for="tagName in tagNames"
                    :key="tagName"
                    class="inline-flex cursor-pointer items-center gap-1 rounded border border-default bg-default px-2 py-1 text-xs text-default"
                  >
                    <input
                      type="checkbox"
                      :checked="entry.tags.includes(tagName)"
                      :aria-label="`Entry ${index + 1} tag ${tagName}`"
                      class="rounded border-default"
                      @change="toggleManyEntryTag(entry, tagName, $event)"
                    />
                    {{ tagName }}
                  </label>
                </div>
              </template>
            </div>
          </div>
        </fieldset>

        <fieldset class="space-y-3 border-t border-default pt-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <legend class="text-sm font-semibold text-highlighted">Model stage</legend>
              <p class="text-xs text-muted">
                Runs the toolless, read-only, network-less <code>classifier</code> Agent when human and static stages are unknown.
                New model stages start in <code>shadow</code> mode.
              </p>
            </div>
            <UButton
              v-if="draft.modelStage === undefined"
              type="button"
              icon="i-lucide-plus"
              label="Add model stage"
              size="xs"
              color="neutral"
              variant="outline"
              @click="addModelStage"
            />
            <UButton
              v-else
              type="button"
              icon="i-lucide-x"
              label="Remove model stage"
              size="xs"
              color="neutral"
              variant="ghost"
              @click="removeModelStage"
            />
          </div>

          <p v-if="draft.modelStage === undefined" class="text-xs text-muted">
            No model stage configured. Only human labels and static entries will classify work.
          </p>

          <div v-else class="space-y-4 rounded-md border border-default p-3" data-model-stage-editor>
            <UAlert
              v-if="toollessWarning"
              color="warning"
              variant="soft"
              icon="i-lucide-triangle-alert"
              title="No counted Runner can run the classifier Agent toolless"
              :description="toollessWarning"
              role="alert"
            />

            <UFormField
              label="Mode"
              :description="activeModelModeDescription"
            >
              <select
                :value="draft.modelStage.mode"
                aria-label="Model stage mode"
                class="w-full max-w-xs rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
                @change="onModelModeChange"
              >
                <option v-for="option in classifierModelModeOptions" :key="option.value" :value="option.value">
                  {{ option.label }} ({{ option.value }})
                </option>
              </select>
            </UFormField>

            <UAlert
              v-if="resetToShadowOnInputChange && draft.modelStage.mode === 'shadow'"
              color="info"
              variant="soft"
              icon="i-lucide-info"
              title="Mode reset to shadow"
              description="Changing the model stage inputs returns it to shadow mode and starts a new agreement Experiment unless you choose live in this edit."
              role="status"
            />

            <UAlert
              v-if="draft.modelStage.mode === 'live' && (originalModelMode !== 'live' || resetToShadowOnInputChange)"
              color="warning"
              variant="soft"
              icon="i-lucide-triangle-alert"
              title="Shadow period skipped"
              :description="ClassifierShadowSkippedNotice"
              role="alert"
            />

            <UFormField
              v-if="draft.modelStage.mode === 'shadow'"
              label="Agreement error rate"
              :description="ExperimentErrorRateHelp"
              :error="fieldErrors.agreementErrorRate"
            >
              <UInput
                v-model="draft.modelStage.agreementErrorRate"
                aria-label="Agreement error rate"
                type="number"
                step="0.01"
                min="0"
                max="1"
                placeholder="0.05"
                class="w-full max-w-xs"
              />
            </UFormField>

            <div class="space-y-2">
              <div class="text-xs font-medium text-highlighted">Declared inputs</div>
              <p v-if="fieldErrors.modelStage" class="text-xs text-error" role="alert">{{ fieldErrors.modelStage }}</p>
              <div class="space-y-2" role="group" aria-label="Model stage inputs">
                <label
                  v-for="option in classifierModelInputOptions"
                  :key="option.value"
                  class="flex cursor-pointer items-start gap-2.5 rounded-md border border-default bg-default p-2.5 text-xs"
                  :data-model-input="option.value"
                >
                  <input
                    type="checkbox"
                    :value="option.value"
                    :checked="draft.modelStage.inputs.includes(option.value)"
                    :aria-label="`Model input ${option.value}`"
                    class="mt-0.5 rounded border-default"
                    @change="toggleModelInput(option.value, $event)"
                  />
                  <span class="min-w-0 space-y-0.5">
                    <span class="flex flex-wrap items-center gap-1.5">
                      <span class="font-medium text-highlighted">{{ option.label }}</span>
                      <code class="text-muted">{{ option.value }}</code>
                    </span>
                    <span class="block text-muted">{{ option.disclosure }}</span>
                  </span>
                </label>
              </div>
            </div>
          </div>
        </fieldset>
      </form>
    </template>

    <template #footer="{ close }">
      <UButton
        label="Cancel"
        color="neutral"
        variant="outline"
        :disabled="saving"
        :title="saving ? 'Wait until the Classifier finishes saving' : undefined"
        @click="close"
      />
      <UButton
        type="submit"
        form="classifier-editor-form"
        :label="submitLabel"
        :loading="saving"
        :disabled="saving"
      />
    </template>
  </UModal>
</template>
