<script setup lang="ts">
import type { TeamDetail } from '@kitman-sh/sdk/effect'
import {
  addWorkflowStateAtom,
  deleteWorkflowStateAtom,
  reorderWorkflowStatesAtom,
  setDefaultWorkflowStateAtom,
  updateWorkflowStateAtom
} from '~/utils/team-atoms'
import { agentMark } from '~/utils/task-view'
import { moved, placed, replacementChoices, workflowGroups } from '~/utils/workflow-view'
import TeamMilestoneMapping from './TeamMilestoneMapping.vue'

type WorkflowState = TeamDetail['states'][number]

type Group = ReturnType<typeof workflowGroups>[number]

const props = defineProps<{ workspaceId: string; team: TeamDetail }>()

const ref_ = computed(() => ({ workspaceId: props.workspaceId, teamId: props.team.id }))

const add = useAtomAction(addWorkflowStateAtom)

const update = useAtomAction(updateWorkflowStateAtom)

const reorder = useAtomAction(reorderWorkflowStatesAtom)

const remove = useAtomAction(deleteWorkflowStateAtom)

const setDefault = useAtomAction(setDefaultWorkflowStateAtom)

const failure = computed(
  () => add.failure.value || update.failure.value || reorder.failure.value || setDefault.failure.value
)

const busy = computed(() => update.pending.value || reorder.pending.value || setDefault.pending.value)

const groups = computed(() => workflowGroups(props.team.states))

const tasks = (count: number) => (count === 1 ? '1 Task' : `${count} Tasks`)

/** Names typed and not yet saved, by state. */
const drafts = reactive<Record<string, string | undefined>>({})

const rename = (state: WorkflowState) => {
  const name = drafts[state.id]?.trim()

  drafts[state.id] = undefined

  if (name === undefined || name.length === 0 || name === state.name) return

  return update.run({ ...ref_.value, stateId: state.id, change: { name } })
}

const setPickup = (state: WorkflowState, agentPickup: boolean) =>
  update.run({ ...ref_.value, stateId: state.id, change: { agentPickup } })

const recolour = useDebounceFn(
  (state: WorkflowState, color: string) =>
    color === state.color ? undefined : update.run({ ...ref_.value, stateId: state.id, change: { color } }),
  400
)

const recolourFrom = (state: WorkflowState, event: Event) =>
  event.target instanceof HTMLInputElement ? recolour(state, event.target.value) : undefined

const saveOrder = (group: Group, stateIds: readonly string[] | undefined) =>
  stateIds === undefined
    ? undefined
    : reorder.run({ ...ref_.value, order: { category: group.category, stateIds: [...stateIds] } })

const ids = (group: Group) => group.states.map(state => state.id)

const move = (group: Group, state: WorkflowState, by: -1 | 1) => saveOrder(group, moved(ids(group), state.id, by))

const draggable = (group: Group) => group.category !== 'triage' && group.states.length > 1

const dragging = ref<{ readonly category: string; readonly stateId: string }>()

const drop = (group: Group, target: WorkflowState) => {
  const dragged = dragging.value

  dragging.value = undefined

  if (dragged?.category === group.category) return saveOrder(group, placed(ids(group), dragged.stateId, target.id))
}

/** The name typed for a new state, by category. */
const added = reactive<Record<string, string>>({})

const addTo = (group: Group) => {
  const name = added[group.category]?.trim()

  if (name === undefined || name.length === 0) return

  return add
    .run({ ...ref_.value, state: { name, category: group.category, color: '#94a3b8' } })
    .then(done => {
      if (done) added[group.category] = ''
    })
}

const deleting = ref<WorkflowState>()

const replacementId = ref<string>()

const replacements = computed(() =>
  deleting.value === undefined
    ? []
    : replacementChoices(props.team.states, deleting.value.id).map(state => ({ label: state.name, value: state.id }))
)

const replacementName = computed(() => replacements.value.find(item => item.value === replacementId.value)?.label)

const askToDelete = (state: WorkflowState) => {
  deleting.value = state
  replacementId.value = state.id === props.team.defaultStateId ? undefined : props.team.defaultStateId
  remove.failure.value = ''
}

/** Leaves focus in the delete prompt the menu opened, instead of the menu's trigger. */
const keepFocusOnDeletePrompt = (event: Event) => {
  if (deleting.value !== undefined) event.preventDefault()
}

const focusStateActions = (stateId: string) =>
  nextTick(() => document.querySelector<HTMLElement>(`[data-state-actions="${stateId}"]`)?.focus())

const keepState = (state: WorkflowState) => {
  deleting.value = undefined

  return focusStateActions(state.id)
}

const deleteConsequence = (state: WorkflowState) =>
  state.taskCount === 0
    ? `Delete ${state.name}, which no Task is in`
    : `Delete ${state.name}, moving ${tasks(state.taskCount)} to ${replacementName.value ?? '…'}`

const confirmDelete = () => {
  const state = deleting.value

  if (state === undefined || replacementId.value === undefined) return

  const replacement = replacementId.value

  return remove.run({ ...ref_.value, stateId: state.id, replacementStateId: replacement }).then(done => {
    if (!done) return

    deleting.value = undefined

    // The deleted state's menu is gone, so focus moves to its replacement's.
    return focusStateActions(replacement)
  })
}
</script>

<template>
  <div class="space-y-8">
    <UAlert
      v-if="failure"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The workflow did not change"
      :description="failure"
      role="alert"
    />
    <section aria-labelledby="workflow-states" class="space-y-6">
      <div>
        <h2 id="workflow-states" class="text-base font-semibold">States</h2>
        <p class="text-sm text-muted">Drag a state, or use Move up and Move down, to order it within its category.</p>
        <p class="text-sm text-muted">
          <UIcon :name="agentMark.icon" class="size-4 align-text-bottom" aria-hidden="true" />
          {{ agentMark.label }}: moving a Task into a state with this switch on starts its Task Type's Loop.
        </p>
      </div>
      <section
        v-for="group in groups"
        :key="group.category"
        :aria-labelledby="`workflow-${group.category}`"
        class="space-y-2"
      >
        <h3 :id="`workflow-${group.category}`" class="text-xs font-semibold uppercase tracking-wide text-muted">
          {{ group.label }}
        </h3>
        <p v-if="group.category === 'triage'" class="text-sm text-muted">Set up in the Triage settings.</p>
        <p v-else-if="group.states.length === 0" class="text-sm text-muted">No {{ group.label.toLowerCase() }} states.</p>
        <ol class="kitman-workflow-states">
          <li
            v-for="(state, index) in group.states"
            :key="state.id"
            class="kitman-workflow-state"
            :class="{ 'flex-wrap': deleting?.id === state.id }"
            :draggable="draggable(group)"
            @dragstart="dragging = { category: group.category, stateId: state.id }"
            @dragend="dragging = undefined"
            @dragover.prevent
            @drop.prevent="drop(group, state)"
          >
            <UIcon
              name="i-lucide-grip-vertical"
              class="size-4 shrink-0 cursor-grab text-muted max-sm:hidden"
              :class="{ invisible: !draggable(group) }"
              aria-hidden="true"
            />
            <template v-if="group.category === 'triage'">
              <span class="kitman-workflow-swatch" :style="{ backgroundColor: state.color }" aria-hidden="true" />
              <span class="min-w-0 flex-1 truncate px-2.5 text-sm">{{ state.name }}</span>
              <span class="shrink-0 text-xs text-muted">
                {{ state.taskCount }}<span class="max-sm:sr-only">{{ state.taskCount === 1 ? ' Task' : ' Tasks' }}</span>
              </span>
            </template>
            <template v-else>
              <input
                type="color"
                class="kitman-workflow-swatch"
                :value="state.color"
                :aria-label="`Colour of ${state.name}`"
                @input="recolourFrom(state, $event)"
              >
              <UInput
                :model-value="drafts[state.id] ?? state.name"
                variant="ghost"
                class="min-w-0 flex-1"
                maxlength="60"
                :aria-label="`Name of ${state.name}`"
                @update:model-value="drafts[state.id] = String($event)"
                @blur="rename(state)"
                @keydown.enter.prevent="rename(state)"
                @keydown.escape="drafts[state.id] = undefined"
              />
              <label class="kitman-workflow-pickup" :title="agentMark.label">
                <USwitch
                  :model-value="state.agentPickup"
                  :disabled="busy"
                  checked-icon="i-lucide-bot"
                  size="sm"
                  :aria-label="`Agents pick up Tasks in ${state.name}`"
                  @update:model-value="setPickup(state, $event)"
                />
              </label>
              <span class="shrink-0 text-xs text-muted">
                {{ state.taskCount }}<span class="max-sm:sr-only">{{ state.taskCount === 1 ? ' Task' : ' Tasks' }}</span>
              </span>
              <UBadge v-if="state.id === team.defaultStateId" label="Default" color="neutral" variant="subtle" />
              <UDropdownMenu
                :content="{ onCloseAutoFocus: keepFocusOnDeletePrompt }"
                :items="[
                  [
                    {
                      label: 'Move up',
                      icon: 'i-lucide-arrow-up',
                      disabled: index === 0 || busy,
                      onSelect: () => move(group, state, -1)
                    },
                    {
                      label: 'Move down',
                      icon: 'i-lucide-arrow-down',
                      disabled: index === group.states.length - 1 || busy,
                      onSelect: () => move(group, state, 1)
                    }
                  ],
                  [
                    {
                      label: 'Make default',
                      icon: 'i-lucide-star',
                      disabled: state.id === team.defaultStateId || busy,
                      onSelect: () => setDefault.run({ ...ref_, stateId: state.id })
                    }
                  ],
                  ...(group.category === 'duplicate'
                    ? []
                    : [
                        [
                          {
                            label: 'Delete',
                            icon: 'i-lucide-trash-2',
                            color: 'error' as const,
                            onSelect: () => askToDelete(state)
                          }
                        ]
                      ])
                ]"
              >
                <UButton
                  icon="i-lucide-ellipsis"
                  color="neutral"
                  variant="ghost"
                  size="sm"
                  :aria-label="`Actions for ${state.name}`"
                  :data-state-actions="state.id"
                />
              </UDropdownMenu>
            </template>
            <CommonConfirmPrompt
              v-if="deleting?.id === state.id"
              class="basis-full py-2"
              :confirm-label="deleteConsequence(state)"
              :note="state.id === team.defaultStateId ? 'Its replacement becomes the default state.' : undefined"
              :loading="remove.pending.value"
              :disabled="replacementId === undefined"
              disabled-reason="Choose the state its Tasks move to first"
              @confirm="confirmDelete"
              @keep="keepState(state)"
            >
              <USelect
                v-model="replacementId"
                :items="replacements"
                placeholder="Move its Tasks to"
                size="xs"
                class="w-48"
                aria-label="Replacement state"
                autofocus
              />
              <span v-if="remove.failure.value" class="text-xs text-error" role="alert">{{ remove.failure.value }}</span>
            </CommonConfirmPrompt>
          </li>
        </ol>
        <form v-if="group.canAdd" class="flex items-center gap-2" @submit.prevent="addTo(group)">
          <UIcon name="i-lucide-plus" class="size-4 shrink-0 text-muted" aria-hidden="true" />
          <UInput
            v-model="added[group.category]"
            variant="ghost"
            class="min-w-0 flex-1"
            maxlength="60"
            placeholder="Add a state"
            :aria-label="`New ${group.label.toLowerCase()} state`"
          />
          <UButton
            v-if="added[group.category]?.trim()"
            type="submit"
            label="Add"
            size="xs"
            color="neutral"
            variant="outline"
            :loading="add.pending.value"
          />
        </form>
      </section>
    </section>
    <TeamMilestoneMapping :workspace-id="workspaceId" :team="team" />
  </div>
</template>
