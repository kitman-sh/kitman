<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { TeamDetail, TriageRule } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import { labelsAtom } from '~/utils/labels'
import { repositoriesAtom } from '~/utils/task-atoms'
import { taskTypesAtom } from '~/utils/task-types'
import {
  deleteTriageRuleAtom,
  reorderTriageRulesAtom,
  setTriageRuleEnabledAtom,
  teamsAtom,
  triageRulesAtom
} from '~/utils/team-atoms'
import { describeRule, type RuleNames } from '~/utils/triage-rules'
import { moved } from '~/utils/workflow-view'
import TriageRuleEditor from './TriageRuleEditor.vue'

const props = defineProps<{ workspaceId: string; team: TeamDetail }>()

const rules = useAtomValue(() => triageRulesAtom(props.workspaceId)(props.team.id))

const view = computed(() => readView(rules.value))

const registry = injectRegistry()

const reload = () => registry.refresh(triageRulesAtom(props.workspaceId)(props.team.id))

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const repositories = useAtomValue(() => repositoriesAtom(props.workspaceId))

const labels = useAtomValue(() => labelsAtom(props.workspaceId))

const types = useAtomValue(() => taskTypesAtom(props.workspaceId))

const people = useWorkspacePeople(() => props.workspaceId)

const choicesOf = (items: readonly { readonly id: string; readonly name: string }[] | undefined) =>
  (items ?? []).map(item => ({ label: item.name, value: item.id }))

const choices = computed(() => ({
  people: choicesOf(people.value),
  labels: choicesOf(readValue(readView(labels.value))?.items),
  teams: choicesOf(readValue(readView(teams.value))?.items.filter(other => other.id !== props.team.id)),
  types: choicesOf(readValue(readView(types.value))?.items),
  repositories: choicesOf(readValue(readView(repositories.value))?.items)
}))

const mapOf = (items: readonly { readonly label: string; readonly value: string }[]) =>
  new Map(items.map(item => [item.value, item.label]))

const names = computed<RuleNames>(() => ({
  people: mapOf(choices.value.people),
  labels: mapOf(choices.value.labels),
  teams: mapOf(choicesOf(readValue(readView(teams.value))?.items)),
  types: mapOf(choices.value.types),
  repositories: mapOf(choices.value.repositories),
  states: new Map(props.team.states.map(state => [state.id, state.name]))
}))

const setEnabled = useAtomAction(setTriageRuleEnabledAtom)

const reorder = useAtomAction(reorderTriageRulesAtom)

const remove = useAtomAction(deleteTriageRuleAtom)

const failure = computed(() => setEnabled.failure.value || reorder.failure.value || remove.failure.value)

const busy = computed(() => setEnabled.pending.value || reorder.pending.value || remove.pending.value)

const ref_ = computed(() => ({ workspaceId: props.workspaceId, teamId: props.team.id }))

const busyReason = computed(() => (busy.value ? 'Wait for the other change to be saved' : undefined))

/** The rule whose switch is being saved. */
const switching = ref<string>()

const turn = async (rule: TriageRule, enabled: boolean) => {
  if (busy.value) return

  switching.value = rule.id
  await setEnabled.run({ ...ref_.value, ruleId: rule.id, enabled })
  switching.value = undefined
}

const editorOpen = ref(false)

const editing = ref<TriageRule>()

const edit = (rule?: TriageRule) => {
  editing.value = rule
  editorOpen.value = true
}

/** Moving a row drops its focus, so the moved rule's menu takes it back once the list is read again. */
const movedRule = ref<{ readonly id: string; readonly order: string }>()

const move = (items: readonly TriageRule[], rule: TriageRule, by: -1 | 1) => {
  const ruleIds = moved(
    items.map(item => item.id),
    rule.id,
    by
  )

  if (ruleIds === undefined) return

  movedRule.value = { id: rule.id, order: ruleIds.join() }
  void reorder.run({ ...ref_.value, ruleIds })
}

watch(
  () => readValue(view.value)?.items,
  items => {
    if (movedRule.value === undefined || items?.map(item => item.id).join() !== movedRule.value.order) return

    document.querySelector<HTMLElement>(`[data-rule-actions="${movedRule.value.id}"]`)?.focus()
    movedRule.value = undefined
  },
  { flush: 'post' }
)

const toast = useToast()

const newRule = useTemplateRef<{ $el: HTMLElement }>('newRule')

const confirming = ref<string>()

const keep = (rule: TriageRule) => {
  confirming.value = undefined

  return nextTick(() => document.querySelector<HTMLElement>(`[data-rule-actions="${rule.id}"]`)?.focus())
}

const destroy = (rule: TriageRule) =>
  remove.run({ ...ref_.value, ruleId: rule.id }).then(done => {
    if (!done) return

    confirming.value = undefined
    toast.add({ title: `Deleted ${rule.name}`, icon: 'i-lucide-check' })
    newRule.value?.$el.focus()
  })

const menu = (items: readonly TriageRule[], rule: TriageRule, index: number) => [
  [{ label: 'Edit', icon: 'i-lucide-pencil', onSelect: () => edit(rule) }],
  [
    {
      label: 'Move up',
      icon: 'i-lucide-arrow-up',
      disabled: busy.value || index === 0,
      description: index === 0 ? 'Already the first rule' : busyReason.value,
      onSelect: () => move(items, rule, -1)
    },
    {
      label: 'Move down',
      icon: 'i-lucide-arrow-down',
      disabled: busy.value || index === items.length - 1,
      description: index === items.length - 1 ? 'Already the last rule' : busyReason.value,
      onSelect: () => move(items, rule, 1)
    }
  ],
  [
    {
      label: 'Delete',
      icon: 'i-lucide-trash-2',
      color: 'error' as const,
      disabled: busy.value,
      description: busyReason.value,
      onSelect: () => {
        confirming.value = rule.id
      }
    }
  ]
]
</script>

<template>
  <section aria-labelledby="triage-rules" class="space-y-3">
    <div class="flex flex-wrap items-start justify-between gap-2">
      <div>
        <h3 id="triage-rules" class="text-sm font-semibold">Triage Rules</h3>
        <p class="text-sm text-muted">
          Rules run in order on each Task entering Triage, before triage duty assigns it. A rule that moves a Task to
          another Team runs that Team’s rules next.
        </p>
      </div>
      <UButton ref="newRule" label="New rule" icon="i-lucide-plus" size="sm" :disabled="view.state === 'loading'" :title="view.state === 'loading' ? 'Loading the rules' : undefined" @click="edit()" />
    </div>
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Reading the Triage Rules">
      <USkeleton class="h-14" />
      <USkeleton class="h-14" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Triage Rules could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <div v-else-if="view.value.items.length === 0" class="kitman-rules-empty">
      <p class="text-sm">No rules yet.</p>
      <p class="text-sm text-muted">
        A rule sorts incoming work for you, for example: when the creator is not a member and the title contains
        “security”, move it to the Security Team.
      </p>
    </div>
    <ol v-else class="kitman-rule-list" aria-label="Triage Rules, in the order they run">
      <li
        v-for="(rule, index) in view.value.items"
        :key="rule.id"
        :class="{ 'opacity-60': !rule.enabled }"
      >
        <span class="text-muted tabular-nums" aria-hidden="true">{{ index + 1 }}</span>
        <div class="min-w-0 flex-1">
          <p class="truncate font-medium">{{ rule.name }}</p>
          <p class="text-sm text-muted">{{ describeRule(rule, names) }}</p>
        </div>
        <USwitch
          :model-value="rule.enabled"
          :aria-label="`${rule.name} runs`"
          :loading="switching === rule.id"
          :disabled="busy"
          :title="switching === rule.id ? undefined : busyReason"
          @update:model-value="enabled => turn(rule, Boolean(enabled))"
        />
        <CommonConfirmPrompt
          v-if="confirming === rule.id"
          :confirm-label="`Delete ${rule.name}, so it no longer sorts incoming Tasks`"
          :loading="remove.pending.value"
          :disabled="busy"
          :disabled-reason="remove.pending.value ? undefined : busyReason"
          @confirm="destroy(rule)"
          @keep="keep(rule)"
        />
        <UDropdownMenu v-else :items="menu(view.value.items, rule, index)" :content="{ align: 'end' }">
          <UButton
            icon="i-lucide-ellipsis"
            color="neutral"
            variant="ghost"
            size="sm"
            :aria-label="`Actions for ${rule.name}`"
            :data-rule-actions="rule.id"
          />
        </UDropdownMenu>
      </li>
    </ol>
    <UAlert
      v-if="view.state === 'stale'"
      color="warning"
      variant="soft"
      title="Showing the Triage Rules as last read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <UAlert
      v-if="failure"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The rules were not changed"
      :description="failure"
      role="alert"
    />
    <TriageRuleEditor
      v-model:open="editorOpen"
      :workspace-id="workspaceId"
      :team="team"
      :rule="editing"
      :names="names"
      :choices="choices"
    />
  </section>
</template>
