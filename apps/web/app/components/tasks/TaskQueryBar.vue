<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { useAtomValue } from '@effect/atom-vue'
import { missionsAtom } from '~/utils/missions'
import { readValue, readView } from '~/utils/kitman-atoms'
import { labelsAtom } from '~/utils/labels'
import { repositoriesAtom } from '~/utils/task-atoms'
import { deliveryStatuses, deliveryStatusLabels } from '~/utils/task-delivery'
import {
  chipsToFilter,
  emptyChip,
  filterFields,
  filterToChips,
  groupings,
  orderings,
  splitFilter,
  type FilterChip,
  type FilterField,
  type TaskCondition,
  type TaskQuery
} from '~/utils/task-query'
import { taskTypesAtom } from '~/utils/task-types'
import { priorities } from '~/utils/task-view'
import { teamAtom, teamsAtom } from '~/utils/team-atoms'
import TaskSearchPicker from './TaskSearchPicker.vue'

/** Without a Team, the bar filters across the Workspace and offers no workflow states. */
const props = defineProps<{
  workspaceId: string
  teamId?: string
  /** The tab's own conditions, applied without a chip. */
  tabConditions?: readonly TaskCondition[]
}>()

const query = defineModel<TaskQuery>('query', { required: true })

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const team = useAtomValue(() => teamAtom(props.workspaceId)(props.teamId ?? ''))

const labels = useAtomValue(() => labelsAtom(props.workspaceId))

const types = useAtomValue(() => taskTypesAtom(props.workspaceId))

const repositories = useAtomValue(() => repositoriesAtom(props.workspaceId))

const projects = useAtomValue(() => missionsAtom(props.workspaceId))

const people = useWorkspacePeople(() => props.workspaceId)

type Option = { readonly label: string; readonly value: string }

const named = (items: readonly { readonly id: string; readonly name: string }[] | undefined): Option[] =>
  (items ?? []).map(item => ({ label: item.name, value: item.id }))

const projectList = computed(() => readValue(readView(projects.value))?.items ?? [])

const options = computed((): Partial<Record<FilterField, Option[]>> => {
  const everyone = named(people.value)

  return {
    team: named(readValue(readView(teams.value))?.items),
    state: props.teamId === undefined ? [] : named(readValue(readView(team.value))?.states),
    stateCategory: ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate'].map(value => ({
      label: value[0]?.toUpperCase() + value.slice(1),
      value
    })),
    assignee: [{ label: 'Me', value: 'me' }, { label: 'No assignee', value: 'none' }, ...everyone],
    creator: [{ label: 'Me', value: 'me' }, ...everyone],
    priority: priorities.map(({ label, value }) => ({ label, value })),
    labels: named(readValue(readView(labels.value))?.items),
    repository: [{ label: 'No repository', value: 'none' }, ...named(readValue(readView(repositories.value))?.items)],
    project: [{ label: `No ${missionCopy.nounLower}`, value: 'none' }, ...named(projectList.value)],
    milestone: [
      { label: 'No milestone', value: 'none' },
      ...projectList.value.flatMap(project =>
        project.milestones.map(milestone => ({
          label: `${project.name} · ${milestone.name}`,
          value: milestone.id
        }))
      )
    ],
    type: named(readValue(readView(types.value))?.items),
    run: [
      { label: 'Active', value: 'active' },
      { label: 'Needs a person', value: 'needs_person' },
      { label: 'No Run', value: 'none' }
    ],
    delivery: deliveryStatuses.map(value => ({
      label: deliveryStatusLabels[value],
      value
    }))
  }
})

const fieldItems = computed(() =>
  // SAFETY: `filterFields` has every field as a key.
  (Object.keys(filterFields) as FilterField[])
    .filter(field => field !== 'state' || props.teamId !== undefined)
    .map(field => ({ label: filterFields[field].label, onSelect: () => add(field) }))
)

const split = (filter: TaskQuery['filter']) => splitFilter(filter, props.tabConditions ?? [])

const shownChips = (filter: TaskQuery['filter']) => [
  ...filterToChips({ match: filter.match, conditions: split(filter).shown }).chips
]

/** A tab's own conditions narrow the list whatever the chips say, so its chips can only all match. */
const tabApplied = computed(() => split(query.value.filter).applied.length > 0)

/** Chips being edited are kept here, as the filter leaves out the ones still being filled in. */
const chips = ref<FilterChip[]>(shownChips(query.value.filter))

watch(
  () => query.value.filter,
  filter => {
    if (JSON.stringify(split(filter).shown) !== JSON.stringify(chipsToFilter(filter.match, chips.value).conditions))
      chips.value = shownChips(filter)
  }
)

const publish = () => {
  const { match } = query.value.filter

  query.value = {
    ...query.value,
    filter: { match, conditions: [...split(query.value.filter).applied, ...chipsToFilter(match, chips.value).conditions] }
  }
}

const setChip = (index: number, chip: Partial<FilterChip>) => {
  chips.value = chips.value.map((current, at) => (at === index ? { ...current, ...chip } : current))
  publish()
}

const add = (field: FilterField) => {
  chips.value = [...chips.value, emptyChip(field)]
}

const remove = (index: number) => {
  chips.value = chips.value.filter((_, at) => at !== index)
  publish()
}

const opItems = (field: FilterField) =>
  filterFields[field].ops.flatMap(op => [
    { label: op.label, value: `${op.value}:` },
    { label: op.negated, value: `${op.value}:not` }
  ])

const setOp = (index: number, choice: string) => {
  const [op = '', negate] = choice.split(':')

  setChip(index, { op, negate: negate === 'not' })
}

const multiple = (field: FilterField) => !['text', 'created', 'updated', 'run', 'delivery', 'parent'].includes(field)

/** Keys of Tasks chosen as a parent here, for the chip's label. */
const parentKeys = ref<Record<string, string>>({})

const layouts = [
  { value: 'list', label: 'List', icon: 'i-lucide-list' },
  { value: 'board', label: 'Board', icon: 'i-lucide-square-kanban' }
] as const satisfies readonly { readonly value: TaskQuery['layout']; readonly label: string; readonly icon: string }[]

const update = <K extends keyof TaskQuery>(key: K, value: TaskQuery[K]) => {
  query.value = { ...query.value, [key]: value }
}

const parentPickerOpen = ref<number>()

/** On a phone the filters and arrangement fold behind one button; wider, they always show. */
const arrangeOpen = ref(false)

const arrangeId = useId()
</script>

<template>
  <div class="space-y-2" role="group" aria-label="Filter and arrange Tasks">
    <div class="flex flex-wrap items-center gap-2">
      <slot name="lead" />
      <UButton
        class="sm:hidden"
        icon="i-lucide-sliders-horizontal"
        :label="chips.length > 0 ? `Filters (${chips.length})` : 'Filters'"
        color="neutral"
        variant="outline"
        size="sm"
        :trailing-icon="arrangeOpen ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
        :aria-expanded="arrangeOpen"
        :aria-controls="arrangeId"
        @click="arrangeOpen = !arrangeOpen"
      />
      <div :id="arrangeId" class="flex w-full flex-wrap items-center gap-2 sm:contents" :class="{ 'max-sm:hidden': !arrangeOpen }">
        <UDropdownMenu :items="fieldItems" :content="{ align: 'start' }">
          <UButton icon="i-lucide-list-filter" label="Filter" color="neutral" variant="outline" size="sm" />
        </UDropdownMenu>
        <USelect
          v-if="chips.length > 1 && !tabApplied"
          :model-value="query.filter.match"
          :items="[
            { label: 'Match all', value: 'all' },
            { label: 'Match any', value: 'any' }
          ]"
          size="sm"
          aria-label="Match"
          @update:model-value="match => update('filter', { ...query.filter, match: match as TaskQuery['filter']['match'] })"
        />
        <div class="ms-auto flex flex-wrap items-center gap-2">
          <USelect
            :model-value="query.grouping"
            :items="[...groupings]"
            size="sm"
            aria-label="Group by"
            icon="i-lucide-rows-3"
            @update:model-value="value => update('grouping', value)"
          />
          <USelect
            :model-value="query.ordering"
            :items="[...orderings]"
            size="sm"
            aria-label="Order by"
            icon="i-lucide-arrow-down-wide-narrow"
            @update:model-value="value => update('ordering', value)"
          />
          <USwitch
            :model-value="query.includeTriage"
            label="Triage"
            size="sm"
            @update:model-value="value => update('includeTriage', value)"
          />
          <CommonFilterChips
            :model-value="query.layout"
            label="Layout"
            :items="layouts"
            @update:model-value="value => update('layout', value)"
          />
          <slot />
        </div>

        <ul v-if="chips.length > 0" class="flex basis-full flex-wrap gap-2" aria-label="Filters">
          <li
            v-for="(chip, index) in chips"
            :key="index"
            class="flex max-w-full flex-wrap items-center gap-1 rounded-md border border-default bg-elevated/40 p-1 text-sm"
          >
            <span class="px-1 font-medium">{{ filterFields[chip.field].label }}</span>
            <USelect
              :model-value="`${chip.op}:${chip.negate ? 'not' : ''}`"
              :items="opItems(chip.field)"
              size="xs"
              variant="ghost"
              :aria-label="`${filterFields[chip.field].label} condition`"
              @update:model-value="choice => setOp(index, choice)"
            />
            <USelectMenu
              v-if="multiple(chip.field)"
              :model-value="[...chip.values]"
              :items="options[chip.field] ?? []"
              value-key="value"
              multiple
              size="xs"
              class="min-w-32"
              :placeholder="'Choose…'"
              :aria-label="`${filterFields[chip.field].label} values`"
              @update:model-value="values => setChip(index, { values })"
            />
            <USelect
              v-else-if="chip.field === 'run' || chip.field === 'delivery'"
              :model-value="chip.values[0]"
              :items="options[chip.field] ?? []"
              size="xs"
              placeholder="Choose…"
              :aria-label="`${filterFields[chip.field].label} values`"
              @update:model-value="value => setChip(index, { values: [value] })"
            />
            <UInput
              v-else-if="chip.field === 'text'"
              :model-value="chip.values[0] ?? ''"
              size="xs"
              placeholder="Title, description or key"
              aria-label="Text"
              maxlength="200"
              @update:model-value="value => setChip(index, { values: [String(value)] })"
            />
            <template v-else-if="chip.field === 'created' || chip.field === 'updated'">
              <UInput
                type="date"
                :model-value="chip.values[0] ?? ''"
                size="xs"
                :aria-label="`${filterFields[chip.field].label} from`"
                @update:model-value="value => setChip(index, { values: [String(value), chip.values[1] ?? ''] })"
              />
              <span class="text-muted">and</span>
              <UInput
                type="date"
                :model-value="chip.values[1] ?? ''"
                size="xs"
                :aria-label="`${filterFields[chip.field].label} to`"
                @update:model-value="value => setChip(index, { values: [chip.values[0] ?? '', String(value)] })"
              />
            </template>
            <TaskSearchPicker
              v-else-if="chip.field === 'parent' && chip.op === 'is'"
              :open="parentPickerOpen === index"
              :workspace-id="workspaceId"
              :exclude="[]"
              :label="chip.values[0] ? (parentKeys[chip.values[0]] ?? 'A Task') : 'Choose a Task'"
              search-placeholder="Search Tasks"
              @update:open="open => (parentPickerOpen = open ? index : undefined)"
              @choose="task => ((parentKeys[task.id] = task.key), setChip(index, { values: [task.id] }))"
            />
            <UTooltip :text="`Remove ${filterFields[chip.field].label} filter`">
              <UButton
                icon="i-lucide-x"
                size="xs"
                color="neutral"
                variant="ghost"
                :aria-label="`Remove ${filterFields[chip.field].label} filter`"
                @click="remove(index)"
              />
            </UTooltip>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>
