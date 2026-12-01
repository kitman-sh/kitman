<script setup lang="ts">
import type { TeamDetail, TriageAction, TriageCondition, TriageRule, TriageRuleDraft } from '@kitman-sh/sdk/effect'
import { priorities } from '~/utils/task-view'
import { createTriageRuleAtom, updateTriageRuleAtom } from '~/utils/team-atoms'
import {
  actionKinds,
  blankAction,
  blankCondition,
  conditionFields,
  describeRule,
  origins,
  ruleProblem,
  savedRule,
  type ActionKind,
  type ConditionField,
  type RuleNames
} from '~/utils/triage-rules'

type Choice = { readonly label: string; readonly value: string }

const props = defineProps<{
  workspaceId: string
  team: TeamDetail
  /** The rule to edit; a new one when left out. */
  rule?: TriageRule
  names: RuleNames
  choices: {
    readonly people: readonly Choice[]
    readonly labels: readonly Choice[]
    readonly teams: readonly Choice[]
    readonly types: readonly Choice[]
    readonly repositories: readonly Choice[]
  }
}>()

const emit = defineEmits<{ saved: [rule: TriageRule] }>()

const open = defineModel<boolean>('open', { default: false })

const blank = (): TriageRuleDraft => ({
  name: '',
  enabled: true,
  match: 'all',
  conditions: [blankCondition('creatorIsMember')],
  actions: [blankAction('assign')]
})

const draft = ref<TriageRuleDraft>(blank())

const create = useAtomAction(createTriageRuleAtom)

const update = useAtomAction(updateTriageRuleAtom)

const failure = computed(() => create.failure.value || update.failure.value)

const pending = computed(() => create.pending.value || update.pending.value)

watch(open, opened => {
  if (!opened) return

  create.failure.value = ''
  update.failure.value = ''
  const { rule } = props

  draft.value =
    rule === undefined
      ? blank()
      : { name: rule.name, enabled: rule.enabled, match: rule.match, conditions: rule.conditions, actions: rule.actions }
})

const problem = computed(() => ruleProblem(draft.value))

const preview = computed(() => problem.value ?? describeRule(draft.value, props.names))

const setCondition = (index: number, condition: TriageCondition) => {
  draft.value = {
    ...draft.value,
    conditions: draft.value.conditions.map((other, at) => (at === index ? condition : other))
  }
}

const patch = <C extends TriageCondition>(index: number, condition: C, fields: Partial<C>) =>
  setCondition(index, { ...condition, ...fields })

const setAction = (index: number, action: TriageAction) => {
  draft.value = { ...draft.value, actions: draft.value.actions.map((other, at) => (at === index ? action : other)) }
}

const form = useTemplateRef<HTMLFormElement>('form')

/** Keeps keyboard focus in the form once a row it was on is added or removed. */
const focusAfter = (selector: string) =>
  nextTick(() => form.value?.querySelector<HTMLElement>(selector)?.focus())

const addCondition = () => {
  draft.value = { ...draft.value, conditions: [...draft.value.conditions, blankCondition('text')] }
  void focusAfter('[aria-label^="Condition"]:last-child [aria-label="Field"]')
}

const removeCondition = (index: number) => {
  draft.value = { ...draft.value, conditions: draft.value.conditions.filter((_, at) => at !== index) }
  void focusAfter('[data-add="condition"]')
}

const unusedKinds = (index?: number) =>
  actionKinds.filter(
    kind => !draft.value.actions.some((action, at) => at !== index && action.kind === kind.value)
  )

const addAction = () => {
  const [kind] = unusedKinds()

  if (kind === undefined) return

  draft.value = { ...draft.value, actions: [...draft.value.actions, blankAction(kind.value)] }
  void focusAfter('[aria-label^="Action "]:last-child [aria-label="Action"]')
}

const removeAction = (index: number) => {
  draft.value = { ...draft.value, actions: draft.value.actions.filter((_, at) => at !== index) }
  void focusAfter('[data-add="action"]')
}

/** Each condition's "is" and "is not", in its own words. */
const operators: Record<ConditionField, readonly [string, string]> = {
  creator: ['is', 'is not'],
  creatorIsMember: ['is a member', 'is not a member'],
  origin: ['was made', 'was not made'],
  labels: ['has', 'does not have'],
  priority: ['is', 'is not'],
  repository: ['is', 'is not'],
  text: ['contains', 'does not contain']
}

const operatorItems = (field: ConditionField) => [
  { label: operators[field][0], value: 'is' },
  { label: operators[field][1], value: 'not' }
]

const priorityItems = priorities.map(({ label, value }) => ({ label, value }))

const originItems = origins.map(({ label, value }) => ({ label: `Made ${label}`, value }))

const acceptStates = computed(() =>
  props.team.states
    .filter(state => state.category !== 'triage')
    .map(state => ({ label: state.name, value: state.id }))
)

const setPriority = (index: number, chosen: string) => {
  const priority = priorities.find(item => item.value === chosen)?.value

  if (priority !== undefined) setAction(index, { kind: 'setPriority', priority })
}

const noRepository = '__none__'

const repositoryItems = computed(() => [{ label: 'No repository', value: noRepository }, ...props.choices.repositories])

const submit = () => {
  if (problem.value !== undefined || pending.value) return

  const rule = savedRule(draft.value)

  const saving =
    props.rule === undefined
      ? create.run({ workspaceId: props.workspaceId, teamId: props.team.id, rule })
      : update.run({ workspaceId: props.workspaceId, teamId: props.team.id, ruleId: props.rule.id, rule })

  return saving.then(saved => {
    const value = props.rule === undefined ? create.value.value : update.value.value

    if (!saved || value === undefined) return

    open.value = false
    emit('saved', value)
  })
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="rule === undefined ? 'New Triage Rule' : `Edit ${rule.name}`"
    description="It runs on every Task entering this Team’s Triage, in the order of the rule list."
    :dismissible="!pending"
    :ui="{ content: 'sm:max-w-3xl' }"
  >
    <template #body>
      <form id="triage-rule-form" ref="form" class="space-y-5" @submit.prevent="submit">
        <UAlert
          v-if="failure"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="The rule was not saved"
          :description="failure"
          role="alert"
        />
        <UFormField label="Name" name="rule-name" required>
          <UInput
            :model-value="draft.name"
            maxlength="80"
            placeholder="e.g. Assign security reports"
            class="w-full"
            autofocus
            @update:model-value="name => (draft = { ...draft, name: String(name) })"
          />
        </UFormField>

        <fieldset class="space-y-2">
          <legend class="text-sm font-medium">When a Task entering Triage matches</legend>
          <URadioGroup
            :model-value="draft.match"
            orientation="horizontal"
            :items="[
              { label: 'all of these', value: 'all' },
              { label: 'any of these', value: 'any' }
            ]"
            aria-label="Match all or any of the conditions"
            @update:model-value="match => (draft = { ...draft, match: match === 'any' ? 'any' : 'all' })"
          />
          <ol class="space-y-2">
            <li
              v-for="(condition, index) in draft.conditions"
              :key="index"
              class="kitman-rule-row"
              role="group"
              :aria-label="`Condition ${index + 1}`"
            >
              <USelect
                :model-value="condition.field"
                :items="[...conditionFields]"
                aria-label="Field"
                class="w-48"
                @update:model-value="field => setCondition(index, blankCondition(field as ConditionField))"
              />
              <USelect
                :model-value="condition.negate ? 'not' : 'is'"
                :items="operatorItems(condition.field)"
                aria-label="Operator"
                class="w-44"
                @update:model-value="operator => setCondition(index, { ...condition, negate: operator === 'not' })"
              />
              <USelectMenu
                v-if="condition.field === 'creator'"
                :model-value="[...condition.userIds]"
                :items="[...choices.people]"
                value-key="value"
                multiple
                placeholder="People"
                aria-label="Creators"
                class="min-w-48 flex-1"
                @update:model-value="userIds => patch(index, condition, { userIds })"
              />
              <USelectMenu
                v-else-if="condition.field === 'origin'"
                :model-value="[...condition.kinds]"
                :items="originItems"
                value-key="value"
                multiple
                placeholder="How"
                aria-label="How it was made"
                class="min-w-48 flex-1"
                @update:model-value="kinds => patch(index, condition, { kinds })"
              />
              <template v-else-if="condition.field === 'labels'">
                <USelect
                  :model-value="condition.match"
                  :items="[
                    { label: 'any of', value: 'any' },
                    { label: 'all of', value: 'all' }
                  ]"
                  aria-label="Any or all of the Labels"
                  class="w-28"
                  @update:model-value="match => patch(index, condition, { match: match === 'all' ? 'all' : 'any' })"
                />
                <USelectMenu
                  :model-value="[...condition.labelIds]"
                  :items="[...choices.labels]"
                  value-key="value"
                  multiple
                  placeholder="Labels"
                  aria-label="Labels"
                  class="min-w-40 flex-1"
                  @update:model-value="labelIds => patch(index, condition, { labelIds })"
                />
              </template>
              <USelectMenu
                v-else-if="condition.field === 'priority'"
                :model-value="[...condition.priorities]"
                :items="priorityItems"
                value-key="value"
                multiple
                placeholder="Priorities"
                aria-label="Priorities"
                class="min-w-48 flex-1"
                @update:model-value="chosen => patch(index, condition, { priorities: chosen })"
              />
              <template v-else-if="condition.field === 'repository'">
                <USelectMenu
                  :model-value="[...condition.repoBindingIds]"
                  :items="[...choices.repositories]"
                  value-key="value"
                  multiple
                  placeholder="Repositories"
                  aria-label="Repositories"
                  class="min-w-40 flex-1"
                  @update:model-value="repoBindingIds => patch(index, condition, { repoBindingIds })"
                />
                <UCheckbox
                  :model-value="condition.none"
                  label="or none"
                  @update:model-value="none => patch(index, condition, { none: none === true })"
                />
              </template>
              <UInput
                v-else-if="condition.field === 'text'"
                :model-value="condition.text"
                placeholder="e.g. security"
                aria-label="Text"
                class="min-w-40 flex-1"
                @update:model-value="text => patch(index, condition, { text: String(text) })"
              />
              <UButton
                icon="i-lucide-x"
                color="neutral"
                variant="ghost"
                :aria-label="`Remove condition ${index + 1}`"
                @click="removeCondition(index)"
              />
            </li>
          </ol>
          <UButton
            label="Add condition"
            icon="i-lucide-plus"
            color="neutral"
            variant="outline"
            size="sm"
            data-add="condition"
            @click="addCondition"
          />
        </fieldset>

        <fieldset class="space-y-2">
          <legend class="text-sm font-medium">Then</legend>
          <ol class="space-y-2">
            <li
              v-for="(action, index) in draft.actions"
              :key="index"
              class="kitman-rule-row"
              role="group"
              :aria-label="`Action ${index + 1}`"
            >
              <USelect
                :model-value="action.kind"
                :items="unusedKinds(index)"
                aria-label="Action"
                class="w-48"
                @update:model-value="kind => setAction(index, blankAction(kind as ActionKind))"
              />
              <USelect
                v-if="action.kind === 'setTeam'"
                :model-value="action.teamId || undefined"
                :items="[...choices.teams]"
                placeholder="Team"
                aria-label="Team"
                class="min-w-48 flex-1"
                @update:model-value="teamId => setAction(index, { kind: 'setTeam', teamId: String(teamId) })"
              />
              <USelect
                v-else-if="action.kind === 'setType'"
                :model-value="action.typeId || undefined"
                :items="[...choices.types]"
                placeholder="Task Type"
                aria-label="Task Type"
                class="min-w-48 flex-1"
                @update:model-value="typeId => setAction(index, { kind: 'setType', typeId: String(typeId) })"
              />
              <USelectMenu
                v-else-if="action.kind === 'assign'"
                :model-value="action.assigneeId || undefined"
                :items="[...choices.people]"
                value-key="value"
                placeholder="Person"
                aria-label="Assignee"
                class="min-w-48 flex-1"
                @update:model-value="assigneeId => setAction(index, { kind: 'assign', assigneeId: String(assigneeId) })"
              />
              <USelectMenu
                v-else-if="action.kind === 'addLabels'"
                :model-value="[...action.labelIds]"
                :items="[...choices.labels]"
                value-key="value"
                multiple
                placeholder="Labels"
                aria-label="Labels to add"
                class="min-w-48 flex-1"
                @update:model-value="labelIds => setAction(index, { kind: 'addLabels', labelIds })"
              />
              <USelect
                v-else-if="action.kind === 'setPriority'"
                :model-value="action.priority"
                :items="priorityItems"
                aria-label="Priority"
                class="min-w-48 flex-1"
                @update:model-value="priority => setPriority(index, String(priority))"
              />
              <USelect
                v-else-if="action.kind === 'setRepository'"
                :model-value="action.repoBindingId ?? noRepository"
                :items="repositoryItems"
                aria-label="Repository"
                class="min-w-48 flex-1"
                @update:model-value="
                  repoBindingId =>
                    setAction(
                      index,
                      repoBindingId === noRepository ? { kind: 'setRepository' } : { kind: 'setRepository', repoBindingId: String(repoBindingId) }
                    )
                "
              />
              <USelect
                v-else-if="action.kind === 'accept'"
                :model-value="action.stateId || undefined"
                :items="acceptStates"
                placeholder="State"
                aria-label="State to accept into"
                class="min-w-48 flex-1"
                @update:model-value="stateId => setAction(index, { kind: 'accept', stateId: String(stateId) })"
              />
              <UButton
                icon="i-lucide-x"
                color="neutral"
                variant="ghost"
                :aria-label="`Remove action ${index + 1}`"
                @click="removeAction(index)"
              />
            </li>
          </ol>
          <UButton
            label="Add action"
            icon="i-lucide-plus"
            color="neutral"
            variant="outline"
            size="sm"
            :disabled="unusedKinds().length === 0"
            :title="unusedKinds().length === 0 ? 'Every kind of action is added' : undefined"
            data-add="action"
            @click="addAction"
          />
        </fieldset>

        <section class="kitman-rule-preview" aria-labelledby="triage-rule-preview">
          <h3 id="triage-rule-preview" class="kitman-rule-preview-label">Preview</h3>
          <p :class="{ 'text-muted': problem !== undefined }" aria-live="polite">{{ preview }}</p>
        </section>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          type="submit"
          form="triage-rule-form"
          :label="rule === undefined ? 'Create rule' : 'Save rule'"
          :loading="pending"
          :disabled="problem !== undefined"
          :title="problem"
        />
      </div>
    </template>
  </UModal>
</template>
