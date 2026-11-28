<script setup lang="ts">
import { useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { KitmanClientError, TeamTask, TeamTaskSearchResults } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { markDuplicateAtom, relateTaskAtom, setParentAtom, taskRelationsAtom, unrelateTaskAtom } from '~/utils/task-relations'
import { relationLabel } from '~/utils/task-view'
import TaskSearchPicker from './TaskSearchPicker.vue'
import TaskStateIcon from './TaskStateIcon.vue'

const props = defineProps<{ workspaceId: string; task: TeamTask }>()

type Found = TeamTaskSearchResults['items'][number]

const relations = useAtomValue(() => taskRelationsAtom(props.workspaceId)(props.task.id))

const named = computed(() => readValue(readView(relations.value)))

const order = ['Blocked by', 'Blocks', 'Related', 'Duplicate of', 'Duplicated by']

const groups = computed(() =>
  order.flatMap(label => {
    const items = (named.value?.items ?? []).filter(item => relationLabel(item.kind, item.inverse) === label)

    return items.length === 0 ? [] : [{ label, items }]
  })
)

const kinds = [
  { value: 'blocks', label: 'Blocks' },
  { value: 'blocked-by', label: 'Blocked by' },
  { value: 'related', label: 'Related to' }
] as const

const kind = ref<(typeof kinds)[number]['value']>('blocks')

const relate = useAtomSet(() => relateTaskAtom, { mode: 'promiseExit' })

const unrelate = useAtomSet(() => unrelateTaskAtom, { mode: 'promiseExit' })

const markDuplicate = useAtomSet(() => markDuplicateAtom, { mode: 'promiseExit' })

const setParent = useAtomSet(() => setParentAtom, { mode: 'promiseExit' })

const toast = useToast()

const report = (title: string) => (exit: Exit.Exit<unknown, KitmanClientError>) => {
  if (Exit.isFailure(exit))
    toast.add({ title, description: failureMessage(exit.cause), color: 'error', icon: 'i-lucide-circle-alert' })
}

const add = (other: Found) =>
  (kind.value === 'blocked-by'
    ? relate({
        workspaceId: props.workspaceId,
        taskId: other.id,
        relation: { kind: 'blocks', relatedTaskId: props.task.id }
      })
    : relate({
        workspaceId: props.workspaceId,
        taskId: props.task.id,
        relation: { kind: kind.value, relatedTaskId: other.id }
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

const clearParent = () =>
  setParent({
    workspaceId: props.workspaceId,
    taskId: props.task.id,
    ...(props.task.parentId === undefined ? undefined : { previousParentId: props.task.parentId })
  }).then(report('The parent was not removed'))
</script>

<template>
  <section aria-labelledby="task-relations" class="space-y-2">
    <div class="flex flex-wrap items-center gap-2">
      <h2 id="task-relations" class="text-sm font-semibold">Relations</h2>
      <TaskSearchPicker
        :workspace-id="workspaceId"
        :exclude="[task.id]"
        label="Mark as duplicate of…"
        icon="i-lucide-copy"
        search-placeholder="Find the canonical Task…"
        size="xs"
        class="ms-auto"
        :disabled="task.state.category === 'duplicate'"
        @choose="duplicateOf"
      />
    </div>
    <div v-if="named?.parent" class="flex min-h-8 items-center gap-2 text-sm">
      <span class="w-24 shrink-0 text-xs text-muted">Sub-task of</span>
      <NuxtLink
        :to="`/work/tasks/${encodeURIComponent(named.parent.key)}`"
        class="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 hover:bg-elevated"
      >
        <TaskStateIcon :state="named.parent.state" />
        <span class="font-mono text-xs text-muted">{{ named.parent.key }}</span>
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
    <div v-for="group in groups" :key="group.label" class="flex gap-2 text-sm">
      <span class="w-24 shrink-0 pt-1.5 text-xs text-muted">{{ group.label }}</span>
      <ul class="min-w-0 flex-1 space-y-1">
        <li v-for="item in group.items" :key="item.id" class="flex min-h-8 items-center gap-2">
          <NuxtLink
            :to="`/work/tasks/${encodeURIComponent(item.task.key)}`"
            class="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1 hover:bg-elevated"
          >
            <TaskStateIcon :state="item.task.state" />
            <span class="font-mono text-xs text-muted">{{ item.task.key }}</span>
            <span class="truncate">{{ item.task.title }}</span>
            <span v-if="item.task.team.id !== task.team.id" class="ms-auto shrink-0 text-xs text-muted">
              {{ item.task.team.name }}
            </span>
          </NuxtLink>
          <UButton
            icon="i-lucide-x"
            color="neutral"
            variant="ghost"
            size="xs"
            :aria-label="`Remove ${group.label} ${item.task.key}`"
            @click="remove(item)"
          />
        </li>
      </ul>
    </div>
    <div class="flex items-center gap-2">
      <UIcon name="i-lucide-plus" class="size-4 shrink-0 text-muted" aria-hidden="true" />
      <USelect v-model="kind" :items="[...kinds]" size="sm" variant="ghost" aria-label="Relation" class="w-32" />
      <TaskSearchPicker
        :workspace-id="workspaceId"
        :exclude="[task.id]"
        label="Add a Task…"
        search-placeholder="Find a Task by key or title…"
        size="sm"
        @choose="add"
      />
    </div>
  </section>
</template>
