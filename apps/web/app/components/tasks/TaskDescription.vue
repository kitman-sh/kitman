<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { changedRevision, failureCode, readValue, readView } from '~/utils/kitman-atoms'
import type { TaskChange, TaskChangeOutcome } from '~/utils/task-atoms'
import { teamAtom } from '~/utils/team-atoms'

const props = defineProps<{
  task: TeamTask
  change: (change: TaskChange, quietOn?: string) => Promise<TaskChangeOutcome>
  reload: () => void
}>()

const team = useAtomValue(() => teamAtom(props.task.workspaceId)(props.task.team.id))

/** The Workspace's members, as `@` completes them. */
const people = computed(() => {
  const detail = readValue(readView(team.value))

  return [...(detail?.members ?? []), ...(detail?.nonMembers ?? [])].map(person => ({ id: person.id, label: person.name }))
})

/** What the person typed and has not seen saved, or nothing to show the Task's own description. */
const draft = ref<string>()

/** The revision `draft` was written over. */
const base = ref(props.task.revision)

const saving = ref(false)

/** The revision someone else saved over this person's draft. */
const conflict = ref<number>()

const text = computed(() => draft.value ?? props.task.description ?? '')

watch(
  () => props.task.revision,
  revision => {
    if (draft.value === undefined) base.value = revision
  }
)

const save = (): Promise<void> | undefined => {
  if (draft.value === undefined || saving.value || conflict.value !== undefined) return

  const sent = draft.value

  saving.value = true

  return props
    .change({ kind: 'edit', edit: { description: sent.trim(), expectedRevision: base.value } }, 'TaskChanged')
    .then(exit => {
      saving.value = false

      if (exit === undefined) return

      if (Exit.isSuccess(exit)) {
        base.value = exit.value.revision

        if (draft.value === sent) draft.value = undefined
        else return save()

        return
      }

      if (failureCode(exit.cause) === 'TaskChanged') conflict.value = changedRevision(exit.cause) ?? props.task.revision
    })
}

const saveSoon = useDebounceFn(save, 800)

const edit = (value: string) => {
  draft.value = value
  void saveSoon()
}

const reloadTheirs = () => {
  conflict.value = undefined
  draft.value = undefined
  props.reload()
}

const keepMine = () => {
  base.value = conflict.value ?? base.value
  conflict.value = undefined

  return save()
}
</script>

<template>
  <section aria-labelledby="task-description" class="space-y-2">
    <div class="flex items-center justify-between gap-2">
      <h2 id="task-description" class="text-sm font-semibold">Description</h2>
      <span class="text-xs text-muted" role="status">
        {{ saving ? 'Saving…' : draft !== undefined && conflict === undefined ? 'Unsaved' : '' }}
      </span>
    </div>
    <UAlert
      v-if="conflict !== undefined"
      color="warning"
      variant="soft"
      icon="i-lucide-users"
      title="Changed by someone else — reload or keep yours"
      role="alert"
      :actions="[
        { label: 'Reload', color: 'neutral', variant: 'outline', onClick: reloadTheirs },
        { label: 'Keep yours', color: 'warning', variant: 'solid', onClick: keepMine }
      ]"
    />
    <UEditor
      v-slot="{ editor }"
      :model-value="text"
      content-type="markdown"
      placeholder="Add a description… Type @ to mention someone"
      class="kitman-task-description"
      :ui="{ base: 'sm:px-0 [&_p]:leading-(--text-body--line-height)' }"
      aria-label="Description"
      @update:model-value="edit(String($event ?? ''))"
      @blur="save"
    >
      <UEditorMentionMenu :editor="editor" :items="people" />
    </UEditor>
  </section>
</template>
