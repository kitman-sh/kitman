<script setup lang="ts">
import type { AgentRule, Classifier } from '@kitman/core'
import { antigravityRejectsEffort, buildAgentRuleFactCatalogue } from '@kitman/core/browser'
import FactPredicateBuilder from '~/components/loops/FactPredicateBuilder.vue'
import {
  agentRuleErrorMessage,
  draftFromAgentRule,
  emptyAgentRuleDraft,
  emptyChoiceCandidateDraft,
  emptyInstructionPatchDraft,
  emptyProfileCandidateDraft,
  ruleEffortOptions,
  ruleHarnessOptions,
  ruleInstructionModeOptions,
  toAgentRuleCreatePayload,
  toAgentRuleUpdatePayload,
  validateAgentRuleDraft,
  type AgentRuleDraft,
  type AgentRuleFieldErrors,
  type RuleCandidateDraft
} from '~/utils/agent-rules'
import { kitmanRequest } from '~/utils/browser-request'
import { classifierTagOptionsMap } from '~/utils/fact-predicates'

const props = withDefaults(
  defineProps<{
    workspaceId: string
    teamId: string
    teamName?: string | undefined
    rule?: AgentRule | undefined
    profileNames: readonly string[]
    agentIds: readonly string[]
    loopIds: readonly string[]
    classifiers?: readonly Classifier[]
    classifiersUnavailable?: boolean
  }>(),
  {
    teamName: undefined,
    rule: undefined,
    classifiers: () => [],
    classifiersUnavailable: false
  }
)

const factCatalogue = computed(() => buildAgentRuleFactCatalogue(props.classifiers))

const tagOptions = computed(() => classifierTagOptionsMap(props.classifiers))

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  saved: [rule: AgentRule, mode: 'create' | 'edit']
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const queryClient = useQueryClient()

let activeSubmitId = 0

const draft = reactive<AgentRuleDraft>(emptyAgentRuleDraft())

const fieldErrors = ref<AgentRuleFieldErrors>({})

const submitError = ref('')

const saving = ref(false)

const isEditing = computed(() => props.rule !== undefined)

const modalTitle = computed(() => (isEditing.value ? 'Edit Agent Rule' : 'New Agent Rule'))

const ownerLabel = computed(() => (props.teamId ? (props.teamName ? `Team ${props.teamName}` : 'this Team') : 'the Workspace'))

const modalDescription = computed(() =>
  isEditing.value
    ? `Update this rule for ${ownerLabel.value}. Saves a new revision.`
    : `Create a rule at the end of ${ownerLabel.value}'s list.`
)

const resetFromProps = () => {
  const next = props.rule ? draftFromAgentRule(props.rule) : emptyAgentRuleDraft()

  draft.agentsText = next.agentsText
  draft.role = next.role
  draft.loop = next.loop
  draft.facts = next.facts
  draft.candidates = next.candidates
  draft.effort = next.effort
  draft.skillsAddText = next.skillsAddText
  draft.skillsRemoveText = next.skillsRemoveText
  draft.instructions = next.instructions
  fieldErrors.value = {}
  submitError.value = ''
  saving.value = false
}

watch(
  () => [open.value, props.workspaceId, props.teamId, props.rule?.id] as const,
  ([isOpen]) => {
    activeSubmitId += 1
    saving.value = false

    if (isOpen) resetFromProps()
  },
  { immediate: true }
)

const profileOptionsFor = (currentName: string): readonly { readonly label: string; readonly value: string }[] => {
  const options = props.profileNames.map(name => ({ label: name, value: name }))

  if (currentName && !props.profileNames.includes(currentName))
    return [{ label: `${currentName} (missing)`, value: currentName }, ...options]

  return options
}

const addProfileCandidate = () => {
  draft.candidates.push(emptyProfileCandidateDraft(props.profileNames[0] ?? ''))
}

const addChoiceCandidate = () => {
  draft.candidates.push(emptyChoiceCandidateDraft('claude'))
}

const removeCandidate = (index: number) => {
  draft.candidates.splice(index, 1)
}

const switchCandidateKind = (index: number, kind: 'profile' | 'choice') => {
  const existing = draft.candidates[index]

  if (!existing || existing.kind === kind) return

  draft.candidates[index] =
    kind === 'profile'
      ? emptyProfileCandidateDraft(props.profileNames[0] ?? '')
      : emptyChoiceCandidateDraft('claude')
}

const onCandidateKindEvent = (index: number, event: Event) => {
  if (event.target instanceof HTMLSelectElement)
    switchCandidateKind(index, event.target.value === 'choice' ? 'choice' : 'profile')
}

const onCandidateHarnessEvent = (candidate: Extract<RuleCandidateDraft, { kind: 'choice' }>, event: Event) => {
  if (event.target instanceof HTMLSelectElement) onCandidateHarnessChange(candidate, event.target.value)
}

const onCandidateHarnessChange = (candidate: Extract<RuleCandidateDraft, { kind: 'choice' }>, harness: string) => {
  const found = ruleHarnessOptions.find(option => option.value === harness)

  if (found) candidate.harness = found.value
}

const addInstructionPatch = () => {
  draft.instructions.push(emptyInstructionPatchDraft())
}

const removeInstructionPatch = (index: number) => {
  draft.instructions.splice(index, 1)
}

const onSubmit = async () => {
  if (saving.value) return

  fieldErrors.value = validateAgentRuleDraft(draft, {
    catalogue: factCatalogue.value,
    tagOptions: tagOptions.value,
    classifiersUnavailable: props.classifiersUnavailable
  })
  submitError.value = ''

  if (Object.keys(fieldErrors.value).length > 0) return

  saving.value = true
  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const existingRule = props.rule
  const targetRuleId = existingRule?.id
  const submitId = ++activeSubmitId

  const isSameTarget = () =>
    submitId === activeSubmitId &&
    open.value &&
    props.workspaceId === targetWorkspaceId &&
    props.teamId === targetTeamId &&
    props.rule?.id === targetRuleId

  try {
    const client = createKitmanClient(apiBaseUrl)
    const predicateOptions = { catalogue: factCatalogue.value, tagOptions: tagOptions.value }

    const saved = existingRule
      ? await kitmanRequest(
          'updateAgentRule',
          client.updateAgentRule(
            targetWorkspaceId,
            existingRule.id,
            toAgentRuleUpdatePayload(draft, targetTeamId || undefined, predicateOptions)
          )
        )
      : await kitmanRequest(
          'createAgentRule',
          client.createAgentRule(
            targetWorkspaceId,
            toAgentRuleCreatePayload(draft, targetTeamId || undefined, predicateOptions)
          )
        )

    if (!isSameTarget()) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['kitman', 'agent-rules', targetWorkspaceId] }),
        queryClient.invalidateQueries({ queryKey: ['kitman', 'program-agents', targetWorkspaceId] }),
        queryClient.invalidateQueries({ queryKey: ['kitman', 'agent-resolved', targetWorkspaceId] })
      ])

      return
    }

    emit('saved', saved, existingRule ? 'edit' : 'create')
    open.value = false
  } catch (error) {
    if (isSameTarget()) submitError.value = agentRuleErrorMessage(error, 'Could not save Agent Rule.')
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
    :ui="{ content: 'w-full sm:max-w-2xl', footer: 'justify-end' }"
    @after:leave="emit('afterLeave')"
  >
    <template #body>
      <form id="agent-rule-editor-form" class="space-y-5" novalidate @submit.prevent="onSubmit">
        <UAlert
          v-if="submitError"
          color="error"
          variant="soft"
          icon="i-lucide-triangle-alert"
          title="Could not save Agent Rule"
          :description="submitError"
          role="alert"
        />

        <fieldset class="space-y-3">
          <legend class="text-sm font-semibold text-highlighted">Match</legend>
          <p class="text-xs text-muted">
            Leave all match fields blank to apply to every Agent in every Loop. Agent matching follows Agent inheritance (families).
          </p>

          <UFormField label="Agents" description="Comma-separated Agent ids (optional)." :error="fieldErrors.agents">
            <UInput
              v-model="draft.agentsText"
              aria-label="Agents"
              placeholder="e.g. reviewer, implementer"
              list="agent-rule-agent-options"
              class="w-full"
            />
            <datalist id="agent-rule-agent-options">
              <option v-for="id in agentIds" :key="id" :value="id" />
            </datalist>
          </UFormField>

          <div class="grid gap-3 sm:grid-cols-2">
            <UFormField label="Role" description="Optional Loop role name." :error="fieldErrors.role">
              <UInput v-model="draft.role" aria-label="Role" placeholder="e.g. reviewer" class="w-full" />
            </UFormField>

            <UFormField label="Loop" description="Optional Loop id." :error="fieldErrors.loop">
              <UInput
                v-model="draft.loop"
                aria-label="Loop"
                placeholder="e.g. build"
                list="agent-rule-loop-options"
                class="w-full"
              />
              <datalist id="agent-rule-loop-options">
                <option v-for="id in loopIds" :key="id" :value="id" />
              </datalist>
            </UFormField>
          </div>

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
              v-model="draft.facts"
              :catalogue="factCatalogue"
              :tag-options="tagOptions"
              label="When"
              id-prefix="rule-when"
              empty-text="No Fact conditions. Leave empty for an unconditional rule."
              :error="fieldErrors.facts"
            />
          </div>
        </fieldset>

        <fieldset class="space-y-3 border-t border-default pt-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <legend class="text-sm font-semibold text-highlighted">Candidates</legend>
            <div class="flex flex-wrap gap-2">
              <UButton
                type="button"
                icon="i-lucide-plus"
                label="Add profile"
                size="xs"
                color="neutral"
                variant="outline"
                :disabled="profileNames.length === 0"
                :title="profileNames.length === 0 ? 'Create a Model Profile first' : undefined"
                @click="addProfileCandidate"
              />
              <UButton
                type="button"
                icon="i-lucide-plus"
                label="Add choice"
                size="xs"
                color="neutral"
                variant="outline"
                @click="addChoiceCandidate"
              />
            </div>
          </div>

          <p v-if="draft.candidates.length === 0" class="text-xs text-muted">
            No candidates set. Leave empty to keep the Agent's or earlier rules' candidates.
          </p>

          <p v-if="fieldErrors.candidates" class="text-xs text-error" role="alert">{{ fieldErrors.candidates }}</p>

          <div v-for="(candidate, index) in draft.candidates" :key="candidate.key" class="space-y-2 rounded-md border border-default p-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <span class="text-xs font-medium text-muted">#{{ index + 1 }}</span>
                <select
                  :value="candidate.kind"
                  :aria-label="`Candidate ${index + 1} type`"
                  class="rounded-md border border-default bg-default px-2 py-1 text-xs text-default"
                  @change="onCandidateKindEvent(index, $event)"
                >
                  <option value="profile">Profile</option>
                  <option value="choice">Full choice</option>
                </select>
              </div>
              <UButton
                type="button"
                icon="i-lucide-x"
                :aria-label="`Remove candidate ${index + 1}`"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="removeCandidate(index)"
              />
            </div>

            <div v-if="candidate.kind === 'profile'" class="space-y-1">
              <label :for="`rule-profile-${candidate.key}`" class="sr-only">Model Profile {{ index + 1 }}</label>
              <select
                :id="`rule-profile-${candidate.key}`"
                v-model="candidate.profileName"
                :aria-label="`Candidate ${index + 1} profile`"
                class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
              >
                <option value="" disabled>Select a Model Profile</option>
                <option v-for="option in profileOptionsFor(candidate.profileName)" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </div>

            <div v-else class="grid gap-2 sm:grid-cols-3">
              <div>
                <label :for="`rule-harness-${candidate.key}`" class="mb-1 block text-xs text-muted">Harness</label>
                <select
                  :id="`rule-harness-${candidate.key}`"
                  :value="candidate.harness"
                  :aria-label="`Candidate ${index + 1} harness`"
                  class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
                  @change="onCandidateHarnessEvent(candidate, $event)"
                >
                  <option v-for="option in ruleHarnessOptions" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </option>
                </select>
              </div>

              <div>
                <label :for="`rule-model-${candidate.key}`" class="mb-1 block text-xs text-muted">Model (optional)</label>
                <UInput
                  :id="`rule-model-${candidate.key}`"
                  v-model="candidate.model"
                  :aria-label="`Candidate ${index + 1} model`"
                  placeholder="e.g. claude-sonnet-4"
                  class="w-full"
                />
              </div>

              <div>
                <label :for="`rule-effort-${candidate.key}`" class="mb-1 block text-xs text-muted">Effort (optional)</label>
                <select
                  :id="`rule-effort-${candidate.key}`"
                  v-model="candidate.effort"
                  :aria-label="`Candidate ${index + 1} effort`"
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
        </fieldset>

        <fieldset class="space-y-3 border-t border-default pt-4">
          <legend class="text-sm font-semibold text-highlighted">Effort &amp; Skills</legend>

          <UFormField label="Effort" description="Fills candidates that do not specify an effort.">
            <select
              v-model="draft.effort"
              aria-label="Effort"
              class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default sm:max-w-xs"
            >
              <option v-for="option in ruleEffortOptions" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </select>
          </UFormField>

          <div class="grid gap-3 sm:grid-cols-2">
            <UFormField label="Add skills" description="Comma-separated Kit skill names." :error="fieldErrors.skills">
              <UInput v-model="draft.skillsAddText" aria-label="Add skills" placeholder="e.g. code-review, tdd" class="w-full" />
            </UFormField>

            <UFormField label="Remove skills" description="Comma-separated Kit skill names.">
              <UInput v-model="draft.skillsRemoveText" aria-label="Remove skills" placeholder="e.g. legacy-lint" class="w-full" />
            </UFormField>
          </div>
        </fieldset>

        <fieldset class="space-y-3 border-t border-default pt-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <legend class="text-sm font-semibold text-highlighted">Instruction patches</legend>
            <UButton
              type="button"
              icon="i-lucide-plus"
              label="Add section patch"
              size="xs"
              color="neutral"
              variant="outline"
              @click="addInstructionPatch"
            />
          </div>

          <p v-if="draft.instructions.length === 0" class="text-xs text-muted">
            No instruction patches. Append or replace a <code>## Heading</code> section when needed.
          </p>

          <p v-if="fieldErrors.instructions" class="text-xs text-error" role="alert">{{ fieldErrors.instructions }}</p>

          <div v-for="(patch, index) in draft.instructions" :key="patch.key" class="space-y-2 rounded-md border border-default p-3">
            <div class="flex flex-wrap items-end gap-2">
              <div class="min-w-0 flex-1">
                <label :for="`rule-section-${patch.key}`" class="mb-1 block text-xs text-muted">Section heading</label>
                <UInput
                  :id="`rule-section-${patch.key}`"
                  v-model="patch.section"
                  :aria-label="`Instruction patch ${index + 1} section`"
                  placeholder="## House rules"
                  class="w-full"
                />
              </div>

              <div>
                <label :for="`rule-mode-${patch.key}`" class="mb-1 block text-xs text-muted">Mode</label>
                <select
                  :id="`rule-mode-${patch.key}`"
                  v-model="patch.mode"
                  :aria-label="`Instruction patch ${index + 1} mode`"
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
                :aria-label="`Remove instruction patch ${index + 1}`"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="removeInstructionPatch(index)"
              />
            </div>

            <div>
              <label :for="`rule-text-${patch.key}`" class="mb-1 block text-xs text-muted">Text</label>
              <UTextarea
                :id="`rule-text-${patch.key}`"
                v-model="patch.text"
                :aria-label="`Instruction patch ${index + 1} text`"
                :rows="3"
                placeholder="Instructions to append or replace in this section."
                class="w-full"
              />
            </div>
          </div>
        </fieldset>

      </form>
    </template>

    <template #footer="{ close }">
      <UButton label="Cancel" color="neutral" variant="outline" :disabled="saving" :title="saving ? 'Wait until the rule finishes saving' : undefined" @click="close" />
      <UButton type="submit" form="agent-rule-editor-form" :label="isEditing ? 'Save rule' : 'Create rule'" :loading="saving" :disabled="saving" />
    </template>
  </UModal>
</template>
