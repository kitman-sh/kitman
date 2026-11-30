<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TeamTask, TeamTaskBatch } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import { labelsAtom } from '~/utils/labels'
import { batchTasksAtom, repositoriesAtom } from '~/utils/task-atoms'
import { taskTypesAtom } from '~/utils/task-types'
import { batchLabel, priorities } from '~/utils/task-view'
import { teamAtom, teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{ workspaceId: string; teamId: string; tasks: readonly TeamTask[] }>()

const emit = defineEmits<{ clear: [] }>()

const team = useAtomValue(() => teamAtom(props.workspaceId)(props.teamId))

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const types = useAtomValue(() => taskTypesAtom(props.workspaceId))

const labels = useAtomValue(() => labelsAtom(props.workspaceId))

const repositories = useAtomValue(() => repositoriesAtom(props.workspaceId))

const people = useWorkspacePeople(() => props.workspaceId)

const batch = useAtomAction(batchTasksAtom)

const toast = useToast()

const apply = (label: string, command: TeamTaskBatch['command']) =>
  batch.run({ workspaceId: props.workspaceId, batch: { taskIds: props.tasks.map(task => task.id), command } }).then(done => {
    if (done) toast.add({ title: `${label}: ${props.tasks.length} Tasks`, icon: 'i-lucide-check' })
    else toast.add({ title: 'No Task was changed', description: batch.failure.value, color: 'error', icon: 'i-lucide-circle-alert' })
  })

type Choice = { readonly label: string; readonly command: TeamTaskBatch['command'] }

const named = (items: readonly { readonly id: string; readonly name: string }[] | undefined) => items ?? []

const commands = computed(() => {
  const present = new Set(props.tasks.flatMap(task => task.labels.map(label => label.id)))
  const labelList = named(readValue(readView(labels.value))?.items)

  const menus: readonly {
    readonly label: string
    readonly kind: TeamTaskBatch['command']['kind']
    readonly icon: string
    readonly choices: readonly Choice[]
  }[] = [
    {
      label: 'State',
      kind: 'changeState',
      icon: 'i-lucide-circle-dashed',
      choices: named(readValue(readView(team.value))?.states).map(state => ({
        label: state.name,
        command: { kind: 'changeState', stateId: state.id }
      }))
    },
    {
      label: 'Priority',
      kind: 'setPriority',
      icon: 'i-lucide-signal-high',
      choices: priorities.map(({ label, value }) => ({ label, command: { kind: 'setPriority', priority: value } }))
    },
    {
      label: 'Type',
      kind: 'setType',
      icon: 'i-lucide-shapes',
      choices: named(readValue(readView(types.value))?.items).map(type => ({
        label: type.name,
        command: { kind: 'setType', typeId: type.id }
      }))
    },
    {
      label: 'Assignee',
      kind: 'assign',
      icon: 'i-lucide-circle-user-round',
      choices: [
        { label: 'No assignee', command: { kind: 'assign' } },
        ...named(people.value).map(person => ({
          label: person.name,
          command: { kind: 'assign', assigneeId: person.id } as const
        }))
      ]
    },
    {
      label: 'Add Label',
      kind: 'addLabels',
      icon: 'i-lucide-tag',
      choices: labelList.map(label => ({ label: label.name, command: { kind: 'addLabels', labelIds: [label.id] } }))
    },
    {
      label: 'Remove Label',
      kind: 'removeLabels',
      icon: 'i-lucide-tag',
      choices: labelList
        .filter(label => present.has(label.id))
        .map(label => ({ label: label.name, command: { kind: 'removeLabels', labelIds: [label.id] } }))
    },
    {
      label: 'Repository',
      kind: 'setRepository',
      icon: 'i-lucide-folder',
      choices: [
        { label: 'No repository', command: { kind: 'setRepository' } },
        ...named(readValue(readView(repositories.value))?.items).map(repository => ({
          label: repository.name,
          command: { kind: 'setRepository', repoBindingId: repository.id } as const
        }))
      ]
    },
    {
      label: 'Move to Team',
      kind: 'moveToTeam',
      icon: 'i-lucide-arrow-right-left',
      choices: named(readValue(readView(teams.value))?.items)
        .filter(other => other.id !== props.teamId)
        .map(other => ({ label: other.name, command: { kind: 'moveToTeam', teamId: other.id } }))
    }
  ]

  return menus.map(menu => ({
    ...menu,
    action: batchLabel(menu.kind, props.tasks.length),
    items: menu.choices.map(choice => ({
      label: choice.label,
      onSelect: () => void apply(`${menu.label} ${choice.label}`, choice.command)
    }))
  }))
})
</script>

<template>
  <section class="kitman-batch-bar" aria-label="Selected Tasks">
    <p class="font-medium" aria-live="polite">{{ tasks.length === 1 ? '1 Task' : `${tasks.length} Tasks` }} selected</p>
    <div class="flex flex-wrap items-center gap-1">
      <UDropdownMenu v-for="menu in commands" :key="menu.label" :items="menu.items" :content="{ align: 'start' }">
        <UButton
          :icon="menu.icon"
          :label="menu.action"
          size="sm"
          color="neutral"
          variant="outline"
          :disabled="menu.items.length === 0"
          :title="menu.items.length === 0 ? 'Nothing to choose for these Tasks' : undefined"
          :loading="batch.pending.value"
        />
      </UDropdownMenu>
      <UButton label="Clear selection" icon="i-lucide-x" size="sm" color="neutral" variant="ghost" @click="emit('clear')" />
    </div>
  </section>
</template>
