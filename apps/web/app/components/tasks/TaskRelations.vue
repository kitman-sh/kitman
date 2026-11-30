<script setup lang="ts">
import { useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { KitmanClientError, TeamTask, TeamTaskSearchResults } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { markDuplicateAtom, relateTaskAtom, setParentAtom, taskRelationsAtom, unrelateTaskAtom } from '~/utils/task-relations'
import { relationRows, type RelationAdd } from '~/utils/task-view'
import TaskSearchPicker from './TaskSearchPicker.vue'
import TaskStateIcon from './TaskStateIcon.vue'

const props = defineProps<{ workspaceId: string; task: TeamTask }>()

type Found = TeamTaskSearchResults['items'][number]

const relations = useAtomValue(() => taskRelationsAtom(props.workspaceId)(props.task.id))

const named = computed(() => readValue(readView(relations.value)))

const rows = computed(() => relationRows(named.value?.items ?? []))

const adding = {
  'blocked-by': { name: 'Add a Task this is blocked by', search: 'Find a Task by key or title…' },
  blocks: { name: 'Add a Task this blocks', search: 'Find a Task by key or title…' },
  related: { name: 'Add a related Task', search: 'Find a Task by key or title…' },
  duplicate: { name: 'Add a Task this duplicates', search: 'Find the canonical Task…' }
} satisfies Record<RelationAdd, { name: string; search: string }>

const relate = useAtomSet(() => relateTaskAtom, { mode: 'promiseExit' })

const unrelate = useAtomSet(() => unrelateTaskAtom, { mode: 'promiseExit' })

const markDuplicate = useAtomSet(() => markDuplicateAtom, { mode: 'promiseExit' })

const setParent = useAtomSet(() => setParentAtom, { mode: 'promiseExit' })

const toast = useToast()

const report = (title: string) => (exit: Exit.Exit<unknown, KitmanClientError>) => {
  if (Exit.isFailure(exit))
    toast.add({ title, description: failureMessage(exit.cause), color: 'error', icon: 'i-lucide-circle-alert' })
}

const relateTo = (kind: Exclude<RelationAdd, 'duplicate'>, other: Found) =>
  (kind === 'blocked-by'
    ? relate({
        workspaceId: props.workspaceId,
        taskId: other.id,
        relation: { kind: 'blocks', relatedTaskId: props.task.id }
      })
    : relate({
        workspaceId: props.workspaceId,
        taskId: props.task.id,
        relation: { kind, relatedTaskId: other.id }
      })
  ).then(report('The Relation was not added'))

const remove = (item: NonNullable<typeof named.value>['items'][number]) =>
  unrelate({
    workspaceId: props.workspaceId,
    taskId: props.task.id,
    relationId: item.id,
    otherTaskId: item.task.id
  }).then(report('The Relation was not removed'))

const duplicateOf = (canonical: Found) =>
  markDuplicate({ workspaceId: props.workspaceId, task: props.task, canonicalTaskId: canonical.id }).then(exit => {
    report('The Task was not marked as a duplicate')(exit)

    if (Exit.isSuccess(exit))
      toast.add({ title: `Marked as a duplicate of ${canonical.key}`, color: 'success', icon: 'i-lucide-copy' })
  })

const add = (kind: RelationAdd, other: Found) => (kind === 'duplicate' ? duplicateOf(other) : relateTo(kind, other))

const clearParent = () =>
  setParent({
    workspaceId: props.workspaceId,
    taskId: props.task.id,
    ...(props.task.parentId === undefined ? undefined : { previousParentId: props.task.parentId })
  }).then(report('The parent was not removed'))
</script>

<template>
  <section aria-labelledby="task-relations" class="space-y-2">
    <h2 id="task-relations" class="text-sm font-semibold">Relations</h2>
    <div v-if="named?.parent" class="kitman-task-relation">
      <span class="kitman-task-relation-label">Sub-task of</span>
      <div class="flex min-h-8 min-w-0 items-center gap-1 text-sm">
        <NuxtLink
          :to="`/work/tasks/${encodeURIComponent(named.parent.key)}`"
          :title="`${named.parent.key} ${named.parent.title}`"
          class="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 hover:bg-elevated"
        >
          <TaskStateIcon :state="named.parent.state" />
          <span class="shrink-0 font-mono text-xs text-muted">{{ named.parent.key }}</span>
          <span class="truncate">{{ named.parent.title }}</span>
        </NuxtLink>
        <UButton
          icon="i-lucide-x"
          color="neutral"
          variant="ghost"
          size="xs"
          :aria-label="`Take it out of ${named.parent.key}`"
          @click="clearParent"
        />
      </div>
    </div>
    <div v-for="row in rows" :key="row.label" class="kitman-task-relation">
      <span class="kitman-task-relation-label">{{ row.label }}</span>
      <div class="min-w-0">
        <ul v-if="row.items.length > 0" class="space-y-1 text-sm">
          <li v-for="item in row.items" :key="item.id" class="flex min-h-8 items-center gap-1">
            <NuxtLink
              :to="`/work/tasks/${encodeURIComponent(item.task.key)}`"
              :title="[item.task.key, item.task.title, item.task.team.id === task.team.id ? '' : item.task.team.name].join(' ').trim()"
              class="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 hover:bg-elevated"
            >
              <TaskStateIcon :state="item.task.state" />
              <span class="shrink-0 font-mono text-xs text-muted">{{ item.task.key }}</span>
              <span class="truncate">{{ item.task.title }}</span>
              <span v-if="item.task.team.id !== task.team.id" class="ms-auto max-w-[45%] truncate text-xs text-muted">
                {{ item.task.team.name }}
              </span>
            </NuxtLink>
            <UButton
              icon="i-lucide-x"
              color="neutral"
              variant="ghost"
              size="xs"
              :aria-label="`Remove ${row.label} ${item.task.key}`"
              @click="remove(item)"
            />
          </li>
        </ul>
        <TaskSearchPicker
          v-if="row.add"
          :workspace-id="workspaceId"
          :exclude="[task.id]"
          label="Add…"
          icon="i-lucide-plus"
          :search-placeholder="adding[row.add].search"
          size="xs"
          :aria-label="adding[row.add].name"
          :disabled="row.add === 'duplicate' && task.state.category === 'duplicate'"
          @choose="found => row.add && add(row.add, found)"
        />
      </div>
    </div>
  </section>
</template>
