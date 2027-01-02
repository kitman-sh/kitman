<script setup lang="ts">
import type { Classifier, Experiment, SignalName } from '@kitman/core'
import { antigravityRejectsEffort, buildAgentRuleFactCatalogue, ExperimentErrorRateHelp } from '@kitman/core/browser'
import FactPredicateBuilder from '~/components/loops/FactPredicateBuilder.vue'
import {
  emptyChoiceCandidateDraft,
  emptyInstructionPatchDraft,
  emptyProfileCandidateDraft,
  ruleEffortOptions,
  ruleHarnessOptions,
  ruleInstructionModeOptions,
  type RuleCandidateDraft
} from '~/utils/agent-rules'
import { kitmanRequest } from '~/utils/browser-request'
import {
  draftFromExperiment,
  draftHasNonRuleArms,
  emptyExperimentArmDraft,
  emptyExperimentDraft,
  emptyExperimentGuardrailDraft,
  experimentDesignOptions,
  experimentDraftChallengerCount,
  experimentDraftMeasureCount,
  experimentDraftPerIntervalErrorRate,
  experimentDraftShareTotal,
  experimentErrorMessage,
  experimentGuardrailSignalOptions,
  experimentQualityMeasureOptions,
  experimentSignalOptions,
  experimentUnitOptions,
  formatErrorRateDisplay,
  formatPerIntervalDisplay,
  guardrailMarginPlaceholder,
  guardrailMarginRangeLabel,
  isExperimentAARequiredError,
  isTrafficSplitDesign,
  parseExperimentErrorRate,
  toExperimentCreatePayload,
  toExperimentUpdatePayload,
  validateExperimentDraft,
  type ExperimentArmDraft,
  type ExperimentDraft,
  type ExperimentFieldErrors,
  type ExperimentGuardrailDraft
} from '~/utils/experiments'
import { classifierTagOptionsMap } from '~/utils/fact-predicates'

const props = withDefaults(
  defineProps<{
    workspaceId: string
    teamId: string
    teamName?: string | undefined
    experiment?: Experiment | undefined
    profileNames: readonly string[]
    agentIds: readonly string[]
    loopIds: readonly string[]
    classifiers?: readonly Classifier[]
    classifiersUnavailable?: boolean
  }>(),
  {
    teamName: undefined,
    experiment: undefined,
    classifiers: () => [],
    classifiersUnavailable: false
  }
)

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  saved: [experiment: Experiment, mode: 'create' | 'edit']
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const queryClient = useQueryClient()

let activeSubmitId = 0

const draft = reactive<ExperimentDraft>(emptyExperimentDraft())

const baselineArmKey = ref('')

const fieldErrors = ref<ExperimentFieldErrors>({})

const submitError = ref('')

const submitErrorIsAA = ref(false)

const saving = ref(false)

const isEditing = computed(() => props.experiment !== undefined)

const hasNonRuleArms = computed(() => (props.experiment ? draftHasNonRuleArms(props.experiment) : false))

const factCatalogue = computed(() => buildAgentRuleFactCatalogue(props.classifiers))

const tagOptions = computed(() => classifierTagOptionsMap(props.classifiers))

const ownerLabel = computed(() =>
  props.teamId ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'
)

const modalTitle = computed(() =>
  isEditing.value ? `Edit Experiment ${props.experiment?.name ?? ''}`.trim() : 'New Experiment'
)

const modalDescription = computed(() =>
  isEditing.value
    ? `Update this draft Experiment for ${ownerLabel.value}. Saves a new revision.`
    : `Create a draft Experiment for ${ownerLabel.value}. Start it when ready.`
)

const activeDesignDescription = computed(
  () => experimentDesignOptions.find(option => option.value === draft.design)?.description
)

const measureCount = computed(() => experimentDraftMeasureCount(draft))

const challengerCount = computed(() => experimentDraftChallengerCount(draft))

const parsedErrorRate = computed(() => parseExperimentErrorRate(draft.errorRate))

const perIntervalRate = computed(() => experimentDraftPerIntervalErrorRate(draft))

const shareTotal = computed(() => experimentDraftShareTotal(draft))

const isTrafficDesign = computed(() => isTrafficSplitDesign(draft.design))

const isCanaryArmLimitReached = computed(() => draft.design === 'canary' && draft.arms.length >= 2)

const errorRateDisplay = computed(() =>
  parsedErrorRate.value === undefined ? 'Invalid (must be strictly between 0 and 1)' : formatErrorRateDisplay(parsedErrorRate.value)
)

const perIntervalDisplay = computed(() => formatPerIntervalDisplay(perIntervalRate.value))

const syncBaselineName = () => {
  draft.baseline = draft.arms.find(arm => arm.key === baselineArmKey.value)?.name ?? ''
}

const resetFromProps = () => {
  const next = props.experiment ? draftFromExperiment(props.experiment) : emptyExperimentDraft()

  draft.name = next.name
  draft.match = next.match
  draft.design = next.design
  draft.unit = next.unit
  draft.signals = next.signals
  draft.quality = next.quality
  draft.sample = next.sample
  draft.stepsText = next.stepsText
  draft.guardrails = next.guardrails
  draft.errorRate = next.errorRate
  draft.baseline = next.baseline
  draft.arms = next.arms
  baselineArmKey.value = next.arms.find(arm => arm.name === next.baseline)?.key ?? next.arms[0]?.key ?? ''
  syncBaselineName()
  fieldErrors.value = {}
  submitError.value = ''
  submitErrorIsAA.value = false
  saving.value = false
}

watch(
  () => draft.design,
  nextDesign => {
    if (isTrafficSplitDesign(nextDesign)) {
      if (draft.quality !== '') draft.quality = ''

      if (draft.guardrails.length === 0) {
        draft.guardrails = [emptyExperimentGuardrailDraft()]
      }
    }

    const nextFieldErrors: ExperimentFieldErrors = { ...fieldErrors.value }

    delete nextFieldErrors.shares
    delete nextFieldErrors.steps
    delete nextFieldErrors.guardrails
    delete nextFieldErrors.guardrailErrors
    fieldErrors.value = nextFieldErrors
  }
)

const addGuardrail = () => {
  const used = new Set(draft.guardrails.map(row => row.signal))
  const nextOption = experimentGuardrailSignalOptions.find(option => !used.has(option.value))

  draft.guardrails.push(emptyExperimentGuardrailDraft(nextOption?.value ?? 'served', ''))
}

const removeGuardrail = (index: number) => {
  if (draft.guardrails.length <= 1) return

  const [removed] = draft.guardrails.splice(index, 1)

  if (removed && fieldErrors.value.guardrailErrors?.[removed.key]) {
    const nextRowErrors = { ...fieldErrors.value.guardrailErrors }

    delete nextRowErrors[removed.key]

    const nextFieldErrors: ExperimentFieldErrors = { ...fieldErrors.value }

    if (Object.keys(nextRowErrors).length > 0) {
      nextFieldErrors.guardrailErrors = nextRowErrors
    } else {
      delete nextFieldErrors.guardrailErrors
      delete nextFieldErrors.guardrails
    }

    fieldErrors.value = nextFieldErrors
  }
}

const guardrailMarginInput = (row: ExperimentGuardrailDraft, value: string | number | undefined) => {
  row.margin = value ?? ''

  if (fieldErrors.value.guardrailErrors?.[row.key]) {
    const nextRowErrors = { ...fieldErrors.value.guardrailErrors }

    delete nextRowErrors[row.key]

    const nextFieldErrors: ExperimentFieldErrors = { ...fieldErrors.value }

    if (Object.keys(nextRowErrors).length > 0) {
      nextFieldErrors.guardrailErrors = nextRowErrors
    } else {
      delete nextFieldErrors.guardrailErrors
      delete nextFieldErrors.guardrails
    }

    fieldErrors.value = nextFieldErrors
  }
}

watch(baselineArmKey, () => {
  syncBaselineName()
})

watch(
  () => [open.value, props.workspaceId, props.teamId, props.experiment?.id] as const,
  ([isOpen]) => {
    activeSubmitId += 1
    saving.value = false

    if (isOpen) resetFromProps()
  },
  { immediate: true }
)

const toggleSignal = (signal: SignalName, event: Event) => {
  const checked = event.target instanceof HTMLInputElement ? event.target.checked : false

  if (checked) {
    if (!draft.signals.includes(signal)) draft.signals = [...draft.signals, signal]
  } else {
    draft.signals = draft.signals.filter(item => item !== signal)
  }

  if (experimentDraftMeasureCount(draft) > 0 && fieldErrors.value.measure) {
    fieldErrors.value = { ...fieldErrors.value, measure: undefined }
  }
}

const onArmNameInput = (arm: ExperimentArmDraft, event: Event) => {
  const nextName = event.target instanceof HTMLInputElement ? event.target.value : arm.name

  arm.name = nextName

  if (baselineArmKey.value === arm.key) draft.baseline = nextName
}

const addArm = () => {
  if (isCanaryArmLimitReached.value) return
  let index = draft.arms.length + 1
  const existing = new Set(draft.arms.map(arm => arm.name.trim()))

  while (existing.has(`challenger-${index}`)) index += 1

  draft.arms.push(emptyExperimentArmDraft(`challenger-${index}`))
}

const removeArm = (index: number) => {
  if (draft.arms.length <= 2) return
  const [removed] = draft.arms.splice(index, 1)

  if (removed && baselineArmKey.value === removed.key) {
    baselineArmKey.value = draft.arms[0]?.key ?? ''
    syncBaselineName()
  }
}

const profileOptionsFor = (currentName: string): readonly { readonly label: string; readonly value: string }[] => {
  const options = props.profileNames.map(name => ({ label: name, value: name }))

  if (currentName && !props.profileNames.includes(currentName)) {
    return [{ label: `${currentName} (missing)`, value: currentName }, ...options]
  }

  return options
}

const addProfileCandidate = (arm: ExperimentArmDraft) => {
  arm.candidates.push(emptyProfileCandidateDraft(props.profileNames[0] ?? ''))
}

const addChoiceCandidate = (arm: ExperimentArmDraft) => {
  arm.candidates.push(emptyChoiceCandidateDraft('claude'))
}

const removeCandidate = (arm: ExperimentArmDraft, index: number) => {
  arm.candidates.splice(index, 1)
}

const onCandidateKindEvent = (arm: ExperimentArmDraft, index: number, event: Event) => {
  if (!(event.target instanceof HTMLSelectElement)) return
  const existing = arm.candidates[index]
  const kind = event.target.value === 'choice' ? 'choice' : 'profile'

  if (!existing || existing.kind === kind) return

  arm.candidates[index] =
    kind === 'profile' ? emptyProfileCandidateDraft(props.profileNames[0] ?? '') : emptyChoiceCandidateDraft('claude')
}

const onCandidateHarnessEvent = (candidate: Extract<RuleCandidateDraft, { kind: 'choice' }>, event: Event) => {
  const target = event.target

  if (!(target instanceof HTMLSelectElement)) return
  const found = ruleHarnessOptions.find(option => option.value === target.value)

  if (found) candidate.harness = found.value
}

const addInstructionPatch = (arm: ExperimentArmDraft) => {
  arm.instructions.push(emptyInstructionPatchDraft())
}

const removeInstructionPatch = (arm: ExperimentArmDraft, index: number) => {
  arm.instructions.splice(index, 1)
}

const onSubmit = async () => {
  if (saving.value || hasNonRuleArms.value) return

  syncBaselineName()
  fieldErrors.value = validateExperimentDraft(draft, {
    catalogue: factCatalogue.value,
    tagOptions: tagOptions.value,
    classifiersUnavailable: props.classifiersUnavailable
  })
  submitError.value = ''
  submitErrorIsAA.value = false

  if (Object.keys(fieldErrors.value).length > 0) return

  saving.value = true
  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const existing = props.experiment
  const targetId = existing?.id
  const submitId = ++activeSubmitId

  const isSameTarget = () =>
    submitId === activeSubmitId &&
    open.value &&
    props.workspaceId === targetWorkspaceId &&
    props.teamId === targetTeamId &&
    props.experiment?.id === targetId

  try {
    const client = createKitmanClient(apiBaseUrl)
    const predicateOptions = { catalogue: factCatalogue.value, tagOptions: tagOptions.value }

    const saved = existing
      ? await kitmanRequest(
          'updateExperiment',
          client.updateExperiment(
            targetWorkspaceId,
            existing.id,
            toExperimentUpdatePayload(draft, targetTeamId || undefined, predicateOptions)
          )
        )
      : await kitmanRequest(
          'createExperiment',
          client.createExperiment(
            targetWorkspaceId,
            toExperimentCreatePayload(draft, targetTeamId || undefined, predicateOptions)
          )
        )

    if (!isSameTarget()) {
      await queryClient.invalidateQueries({ queryKey: ['kitman', 'experiments', targetWorkspaceId] })

      return
    }

    emit('saved', saved, existing ? 'edit' : 'create')
    open.value = false
  } catch (error) {
    if (isSameTarget()) {
      submitErrorIsAA.value = isExperimentAARequiredError(error)
      submitError.value = experimentErrorMessage(error, 'Could not save Experiment.')
    }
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
      <form id="experiment-editor-form" class="space-y-5" novalidate @submit.prevent="onSubmit">
        <UAlert
          v-if="hasNonRuleArms"
          color="warning"
          variant="soft"
          icon="i-lucide-triangle-alert"
          title="Arms are not rule patches"
          description="This Experiment uses Classifier or similar() arm patches, which cannot be edited in the rule editor. Edit it via the CLI or API."
          role="alert"
        />

        <UAlert
          v-if="submitError"
          color="error"
          variant="soft"
          icon="i-lucide-triangle-alert"
          :title="submitErrorIsAA ? 'A/A Experiment required first' : 'Could not save Experiment'"
          :description="submitError"
          role="alert"
        />

        <div class="grid gap-3 sm:grid-cols-2">
          <UFormField label="Name" description="Short name describing what this Experiment compares." :error="fieldErrors.name" class="sm:col-span-2">
            <UInput
              v-model="draft.name"
              aria-label="Experiment name"
              placeholder="e.g. Reviewer model comparison"
              class="w-full"
            />
          </UFormField>

          <UFormField label="Design" :description="activeDesignDescription">
            <select
              v-model="draft.design"
              aria-label="Design"
              class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
            >
              <option v-for="option in experimentDesignOptions" :key="option.value" :value="option.value">
                {{ option.label }} ({{ option.value }})
              </option>
            </select>
          </UFormField>

          <UFormField label="Unit" description="Cluster unit for sticky assignment and verdicts.">
            <select
              v-model="draft.unit"
              aria-label="Unit"
              class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
            >
              <option v-for="option in experimentUnitOptions" :key="option.value" :value="option.value">
                {{ option.label }} ({{ option.value }})
              </option>
            </select>
          </UFormField>
        </div>

        <fieldset v-if="draft.design === 'replay'" class="space-y-3 border-t border-default pt-4" data-replay-sample>
          <legend class="text-sm font-semibold text-highlighted">Replay sample</legend>
          <p class="text-xs text-muted">
            Explicit historical window and maximum sample count to replay across every arm.
          </p>
          <p v-if="fieldErrors.sample" class="text-xs text-error" role="alert">{{ fieldErrors.sample }}</p>

          <div class="grid gap-3 sm:grid-cols-3">
            <UFormField label="Since" description="ISO timestamp (required).">
              <UInput
                v-model="draft.sample.since"
                aria-label="Replay sample since"
                placeholder="2026-12-01T00:00:00.000Z"
                class="w-full"
              />
            </UFormField>

            <UFormField label="Until" description="ISO timestamp (optional).">
              <UInput
                v-model="draft.sample.until"
                aria-label="Replay sample until"
                placeholder="2026-12-31T23:59:59.000Z"
                class="w-full"
              />
            </UFormField>

            <UFormField label="Limit" description="Max historical Steps.">
              <UInput
                :model-value="String(draft.sample.limit)"
                aria-label="Replay sample limit"
                type="number"
                min="1"
                step="1"
                placeholder="20"
                class="w-full"
                @update:model-value="draft.sample.limit = $event ?? ''"
              />
            </UFormField>
          </div>
        </fieldset>

        <fieldset v-if="draft.design === 'split'" class="space-y-3 border-t border-default pt-4" data-split-shares>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <legend class="text-sm font-semibold text-highlighted">Traffic shares</legend>
              <p class="text-xs text-muted">
                Integer percent per arm (at least 1 each), summing to 100.
              </p>
            </div>
            <UBadge
              :color="shareTotal === 100 ? 'success' : 'neutral'"
              variant="subtle"
              size="xs"
              data-share-total
            >
              Total: {{ shareTotal === null ? 'incomplete' : `${shareTotal}%` }}
            </UBadge>
          </div>
          <p v-if="fieldErrors.shares" class="text-xs text-error" role="alert">{{ fieldErrors.shares }}</p>

          <div class="grid gap-3 sm:grid-cols-2">
            <UFormField
              v-for="(arm, armIndex) in draft.arms"
              :key="`share-${arm.key}`"
              :label="`${arm.name.trim() || `Arm ${armIndex + 1}`} (%)`"
            >
              <UInput
                :model-value="String(arm.share)"
                :aria-label="`Arm ${armIndex + 1} share`"
                type="number"
                min="1"
                max="99"
                step="1"
                placeholder="e.g. 50"
                class="w-full"
                @update:model-value="arm.share = $event ?? ''"
              />
            </UFormField>
          </div>
        </fieldset>

        <fieldset v-if="draft.design === 'canary'" class="space-y-3 border-t border-default pt-4" data-canary-steps>
          <legend class="text-sm font-semibold text-highlighted">Canary steps</legend>
          <p class="text-xs text-muted">
            Canary Experiments require exactly 2 arms. Enter strictly increasing integer percent steps for the challenger arm (1 to 100).
          </p>
          <UFormField label="Steps (%)" description="Comma-separated, strictly increasing, e.g. 5, 25, 100." :error="fieldErrors.steps">
            <UInput
              v-model="draft.stepsText"
              aria-label="Canary steps"
              placeholder="5, 25, 100"
              class="w-full max-w-sm"
            />
          </UFormField>
        </fieldset>

        <fieldset v-if="isTrafficDesign" class="space-y-3 border-t border-default pt-4" data-experiment-guardrails>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <legend class="text-sm font-semibold text-highlighted">Guardrails</legend>
              <p class="text-xs text-muted">
                Required for split and canary Experiments. Each guardrail vetoes the challenger if its confidence interval proves it worse by more than the margin.
              </p>
            </div>
            <UButton
              type="button"
              icon="i-lucide-plus"
              label="Add guardrail"
              size="xs"
              color="neutral"
              variant="outline"
              :disabled="draft.guardrails.length >= experimentGuardrailSignalOptions.length"
              :title="draft.guardrails.length >= experimentGuardrailSignalOptions.length ? 'All allowed guardrail Signals are already added' : undefined"
              @click="addGuardrail"
            />
          </div>
          <p v-if="fieldErrors.guardrails" class="text-xs text-error" role="alert">{{ fieldErrors.guardrails }}</p>

          <div
            v-for="(row, index) in draft.guardrails"
            :key="row.key"
            class="space-y-2 rounded-md border border-default p-3"
            :data-guardrail-index="index"
          >
            <div class="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              <UFormField label="Signal">
                <select
                  v-model="row.signal"
                  :aria-label="`Guardrail ${index + 1} signal`"
                  class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
                >
                  <option
                    v-for="option in experimentGuardrailSignalOptions"
                    :key="option.value"
                    :value="option.value"
                  >
                    {{ option.label }} ({{ option.value }})
                  </option>
                </select>
              </UFormField>

              <UFormField
                label="Margin"
                required
                :description="`Required, in ${guardrailMarginRangeLabel(row.signal)}`"
              >
                <UInput
                  :model-value="String(row.margin)"
                  :aria-label="`Guardrail ${index + 1} margin`"
                  type="number"
                  step="any"
                  min="0"
                  :placeholder="`e.g. ${guardrailMarginPlaceholder(row.signal)}`"
                  class="w-full"
                  @update:model-value="guardrailMarginInput(row, $event)"
                />
              </UFormField>

              <UButton
                type="button"
                icon="i-lucide-x"
                :aria-label="`Remove guardrail ${index + 1}`"
                size="xs"
                color="neutral"
                variant="ghost"
                :disabled="draft.guardrails.length <= 1"
                :title="draft.guardrails.length <= 1 ? 'At least one guardrail is required' : undefined"
                @click="removeGuardrail(index)"
              />
            </div>

            <p v-if="fieldErrors.guardrailErrors?.[row.key]" class="text-xs text-error" role="alert">
              {{ fieldErrors.guardrailErrors[row.key] }}
            </p>
          </div>
        </fieldset>

        <fieldset class="space-y-3 border-t border-default pt-4">
          <legend class="text-sm font-semibold text-highlighted">Error rate</legend>
          <div class="grid gap-3 sm:grid-cols-2">
            <UFormField
              label="Error rate"
              :description="ExperimentErrorRateHelp"
              :error="fieldErrors.errorRate"
            >
              <UInput
                :model-value="String(draft.errorRate)"
                aria-label="Error rate"
                type="number"
                step="0.01"
                min="0"
                max="1"
                placeholder="0.05"
                class="w-full"
                @update:model-value="draft.errorRate = $event ?? ''"
              />
            </UFormField>

            <div class="space-y-1.5 rounded-md border border-default bg-elevated/40 p-3 text-xs" data-error-rate-summary>
              <div class="flex items-center justify-between gap-2">
                <span class="text-muted">Selected error rate</span>
                <strong class="text-highlighted">{{ errorRateDisplay }}</strong>
              </div>
              <div class="flex items-center justify-between gap-2" data-per-interval-rate>
                <span class="text-muted">Per-interval rate</span>
                <strong class="text-highlighted">{{ perIntervalDisplay }}</strong>
              </div>
              <p class="text-muted">
                Bonferroni split across <strong>{{ measureCount }}</strong>
                {{ measureCount === 1 ? 'measure' : 'measures' }} and
                <strong>{{ challengerCount }}</strong>
                {{ challengerCount === 1 ? 'challenger' : 'challengers' }}
                (<code>errorRate / (m × k)</code>).
              </p>
            </div>
          </div>
        </fieldset>

        <fieldset class="space-y-3 border-t border-default pt-4">
          <legend class="text-sm font-semibold text-highlighted">Measures</legend>
          <p v-if="fieldErrors.measure" class="text-xs text-error" role="alert">{{ fieldErrors.measure }}</p>

          <UFormField
            label="Quality measure"
            :description="
              isTrafficDesign
                ? 'Finding fates (quality) is unavailable for split and canary Experiments because live-traffic evaluations are not paired.'
                : 'Requires a concluded A/A Experiment on the same match and baseline arm before starting an A/B.'
            "
          >
            <select
              v-model="draft.quality"
              aria-label="Quality measure"
              :disabled="isTrafficDesign"
              class="w-full max-w-xs rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default disabled:opacity-60"
            >
              <option v-for="option in experimentQualityMeasureOptions" :key="option.value || 'none'" :value="option.value">
                {{ option.label }}
              </option>
            </select>
          </UFormField>

          <div class="space-y-1.5">
            <div class="text-xs font-medium text-highlighted">Signals</div>
            <div class="grid gap-1.5 sm:grid-cols-3" role="group" aria-label="Signal measures">
              <label
                v-for="option in experimentSignalOptions"
                :key="option.value"
                class="inline-flex cursor-pointer items-center gap-2 rounded-md border border-default bg-default px-2.5 py-1.5 text-xs text-default"
              >
                <input
                  type="checkbox"
                  :value="option.value"
                  :checked="draft.signals.includes(option.value)"
                  :aria-label="`Signal ${option.value}`"
                  class="rounded border-default"
                  @change="toggleSignal(option.value, $event)"
                />
                <span class="min-w-0 truncate">
                  <span class="font-medium text-highlighted">{{ option.label }}</span>
                  <code class="ml-1 text-muted">{{ option.value }}</code>
                </span>
              </label>
            </div>
          </div>
        </fieldset>

        <fieldset class="space-y-3 border-t border-default pt-4">
          <legend class="text-sm font-semibold text-highlighted">Match</legend>
          <p class="text-xs text-muted">
            Selects which Steps enter this Experiment. Overlapping running Experiments in the same Owner are refused.
          </p>
          <p v-if="fieldErrors.match" class="text-xs text-error" role="alert">{{ fieldErrors.match }}</p>

          <div class="grid gap-3 sm:grid-cols-2">
            <UFormField label="Agents" description="Comma-separated Agent ids (optional)." class="sm:col-span-2">
              <UInput
                v-model="draft.match.agentsText"
                aria-label="Match agents"
                placeholder="e.g. reviewer, implementer"
                list="experiment-agent-options"
                class="w-full"
              />
              <datalist id="experiment-agent-options">
                <option v-for="id in agentIds" :key="id" :value="id" />
              </datalist>
            </UFormField>

            <UFormField label="Role" description="Optional Loop role name.">
              <UInput v-model="draft.match.role" aria-label="Match role" placeholder="e.g. reviewer" class="w-full" />
            </UFormField>

            <UFormField label="Loop" description="Optional Loop id.">
              <UInput
                v-model="draft.match.loop"
                aria-label="Match loop"
                placeholder="e.g. build"
                list="experiment-loop-options"
                class="w-full"
              />
              <datalist id="experiment-loop-options">
                <option v-for="id in loopIds" :key="id" :value="id" />
              </datalist>
            </UFormField>
          </div>

          <label class="inline-flex items-center gap-2 text-xs text-muted">
            <input v-model="draft.match.exact" type="checkbox" aria-label="Exact Agent match" class="rounded border-default" />
            Match exact Agent id only (do not include Agents that extend it)
          </label>

          <div class="space-y-2 border-t border-default pt-3">
            <UAlert
              v-if="classifiersUnavailable"
              color="error"
              variant="soft"
              icon="i-lucide-shield-alert"
              title="Classifiers failed to load"
              description="tag.* Facts are unavailable and cannot be validated until Classifiers load."
              role="alert"
            />
            <FactPredicateBuilder
              v-model="draft.match.facts"
              :catalogue="factCatalogue"
              :tag-options="tagOptions"
              label="When"
              id-prefix="exp-when"
              empty-text="No Fact conditions. Leave empty to match all Steps for the selected Agent/role/Loop."
              :error="fieldErrors.facts"
            />
          </div>
        </fieldset>

        <fieldset class="space-y-4 border-t border-default pt-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <legend class="text-sm font-semibold text-highlighted">Arms</legend>
              <p class="text-xs text-muted">
                Configure at least 2 arms using the rule editor fields (candidates, effort, skills, instructions).
              </p>
            </div>
            <UButton
              type="button"
              icon="i-lucide-plus"
              label="Add arm"
              size="xs"
              color="neutral"
              variant="outline"
              :disabled="isCanaryArmLimitReached"
              :title="isCanaryArmLimitReached ? 'Canary Experiments require exactly 2 arms' : undefined"
              @click="addArm"
            />
          </div>

          <p v-if="fieldErrors.arms" class="text-xs text-error" role="alert">{{ fieldErrors.arms }}</p>

          <UFormField label="Baseline arm" :error="fieldErrors.baseline">
            <select
              v-model="baselineArmKey"
              aria-label="Baseline arm"
              class="w-full max-w-xs rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
            >
              <option v-for="arm in draft.arms" :key="arm.key" :value="arm.key">
                {{ arm.name.trim() || '(unnamed arm)' }}
              </option>
            </select>
          </UFormField>

          <div
            v-for="(arm, armIndex) in draft.arms"
            :key="arm.key"
            class="space-y-3 rounded-md border border-default p-3"
            :data-arm-index="armIndex"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex min-w-0 flex-1 items-center gap-2">
                <UBadge v-if="baselineArmKey === arm.key" color="info" variant="subtle" size="xs">Baseline</UBadge>
                <UBadge v-else color="neutral" variant="subtle" size="xs">Challenger</UBadge>
                <UInput
                  :model-value="arm.name"
                  :aria-label="`Arm ${armIndex + 1} name`"
                  placeholder="Arm name"
                  size="sm"
                  class="max-w-xs flex-1"
                  @input="onArmNameInput(arm, $event)"
                />
              </div>
              <UButton
                type="button"
                icon="i-lucide-x"
                :aria-label="`Remove arm ${armIndex + 1}`"
                size="xs"
                color="neutral"
                variant="ghost"
                :disabled="draft.arms.length <= 2"
                :title="draft.arms.length <= 2 ? 'At least 2 arms are required' : undefined"
                @click="removeArm(armIndex)"
              />
            </div>

            <p v-if="fieldErrors.armErrors?.[arm.key]" class="text-xs text-error" role="alert">
              {{ fieldErrors.armErrors[arm.key] }}
            </p>

            <div class="space-y-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-medium text-highlighted">Candidates</span>
                <div class="flex flex-wrap gap-1.5">
                  <UButton
                    type="button"
                    icon="i-lucide-plus"
                    label="Add profile"
                    size="xs"
                    color="neutral"
                    variant="outline"
                    :disabled="profileNames.length === 0"
                    :title="profileNames.length === 0 ? 'Create a Model Profile first' : undefined"
                    @click="addProfileCandidate(arm)"
                  />
                  <UButton
                    type="button"
                    icon="i-lucide-plus"
                    label="Add choice"
                    size="xs"
                    color="neutral"
                    variant="outline"
                    @click="addChoiceCandidate(arm)"
                  />
                </div>
              </div>

              <p v-if="arm.candidates.length === 0" class="text-xs text-muted">
                No candidate override (keeps the Step's resolved candidates).
              </p>

              <div
                v-for="(candidate, candIndex) in arm.candidates"
                :key="candidate.key"
                class="space-y-2 rounded-md border border-default p-2.5"
              >
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex items-center gap-2">
                    <span class="text-xs text-muted">#{{ candIndex + 1 }}</span>
                    <select
                      :value="candidate.kind"
                      :aria-label="`Arm ${armIndex + 1} candidate ${candIndex + 1} type`"
                      class="rounded-md border border-default bg-default px-2 py-1 text-xs text-default"
                      @change="onCandidateKindEvent(arm, candIndex, $event)"
                    >
                      <option value="profile">Profile</option>
                      <option value="choice">Full choice</option>
                    </select>
                  </div>
                  <UButton
                    type="button"
                    icon="i-lucide-x"
                    :aria-label="`Remove arm ${armIndex + 1} candidate ${candIndex + 1}`"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    @click="removeCandidate(arm, candIndex)"
                  />
                </div>

                <select
                  v-if="candidate.kind === 'profile'"
                  v-model="candidate.profileName"
                  :aria-label="`Arm ${armIndex + 1} candidate ${candIndex + 1} profile`"
                  class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
                >
                  <option value="" disabled>Select a Model Profile</option>
                  <option v-for="option in profileOptionsFor(candidate.profileName)" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </option>
                </select>

                <div v-else class="grid gap-2 sm:grid-cols-3">
                  <div>
                    <label class="mb-1 block text-xs text-muted">Harness</label>
                    <select
                      :value="candidate.harness"
                      :aria-label="`Arm ${armIndex + 1} candidate ${candIndex + 1} harness`"
                      class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
                      @change="onCandidateHarnessEvent(candidate, $event)"
                    >
                      <option v-for="option in ruleHarnessOptions" :key="option.value" :value="option.value">
                        {{ option.label }}
                      </option>
                    </select>
                  </div>

                  <div>
                    <label class="mb-1 block text-xs text-muted">Model (optional)</label>
                    <UInput
                      v-model="candidate.model"
                      :aria-label="`Arm ${armIndex + 1} candidate ${candIndex + 1} model`"
                      placeholder="e.g. claude-sonnet-4"
                      class="w-full"
                    />
                  </div>

                  <div>
                    <label class="mb-1 block text-xs text-muted">Effort (optional)</label>
                    <select
                      v-model="candidate.effort"
                      :aria-label="`Arm ${armIndex + 1} candidate ${candIndex + 1} effort`"
                      :disabled="antigravityRejectsEffort(candidate.harness, candidate.model || undefined)"
                      class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default disabled:opacity-60"
                    >
                      <option v-for="option in ruleEffortOptions" :key="option.value" :value="option.value">
                        {{ option.label }}
                      </option>
                    </select>
                  </div>
                </div>
              </div>
            </div>

            <div class="grid gap-2 sm:grid-cols-3">
              <div>
                <label class="mb-1 block text-xs text-muted">Effort</label>
                <select
                  v-model="arm.effort"
                  :aria-label="`Arm ${armIndex + 1} effort`"
                  class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
                >
                  <option v-for="option in ruleEffortOptions" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </option>
                </select>
              </div>
              <div>
                <label class="mb-1 block text-xs text-muted">Add skills</label>
                <UInput
                  v-model="arm.skillsAddText"
                  :aria-label="`Arm ${armIndex + 1} add skills`"
                  placeholder="code-review, tdd"
                  class="w-full"
                />
              </div>
              <div>
                <label class="mb-1 block text-xs text-muted">Remove skills</label>
                <UInput
                  v-model="arm.skillsRemoveText"
                  :aria-label="`Arm ${armIndex + 1} remove skills`"
                  placeholder="legacy-lint"
                  class="w-full"
                />
              </div>
            </div>

            <div class="space-y-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="text-xs font-medium text-highlighted">Instruction patches</span>
                <UButton
                  type="button"
                  icon="i-lucide-plus"
                  label="Add section patch"
                  size="xs"
                  color="neutral"
                  variant="outline"
                  @click="addInstructionPatch(arm)"
                />
              </div>

              <div
                v-for="(patch, patchIndex) in arm.instructions"
                :key="patch.key"
                class="space-y-2 rounded-md border border-default p-2.5"
              >
                <div class="flex flex-wrap items-end gap-2">
                  <div class="min-w-0 flex-1">
                    <label class="mb-1 block text-xs text-muted">Section heading</label>
                    <UInput
                      v-model="patch.section"
                      :aria-label="`Arm ${armIndex + 1} instruction ${patchIndex + 1} section`"
                      placeholder="## House rules"
                      class="w-full"
                    />
                  </div>
                  <div>
                    <label class="mb-1 block text-xs text-muted">Mode</label>
                    <select
                      v-model="patch.mode"
                      :aria-label="`Arm ${armIndex + 1} instruction ${patchIndex + 1} mode`"
                      class="rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
                    >
                      <option v-for="option in ruleInstructionModeOptions" :key="option.value" :value="option.value">
                        {{ option.label }}
                      </option>
                    </select>
                  </div>
                  <UButton
                    type="button"
                    icon="i-lucide-x"
                    :aria-label="`Remove arm ${armIndex + 1} instruction ${patchIndex + 1}`"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    @click="removeInstructionPatch(arm, patchIndex)"
                  />
                </div>
                <UTextarea
                  v-model="patch.text"
                  :aria-label="`Arm ${armIndex + 1} instruction ${patchIndex + 1} text`"
                  :rows="2"
                  placeholder="Instructions to append or replace in this section."
                  class="w-full"
                />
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
        :title="saving ? 'Wait until the Experiment finishes saving' : undefined"
        @click="close"
      />
      <UButton
        type="submit"
        form="experiment-editor-form"
        :label="isEditing ? 'Save draft' : 'Create experiment'"
        :loading="saving"
        :disabled="saving || hasNonRuleArms"
        :title="hasNonRuleArms ? 'Arms use non-rule patches; edit via the CLI or API' : undefined"
      />
    </template>
  </UModal>
</template>
