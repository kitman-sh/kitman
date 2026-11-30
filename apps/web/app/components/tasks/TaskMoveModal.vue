<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import { moveTaskAtom, previewTaskMoveAtom } from '~/utils/task-atoms'
import { teamsAtom } from '~/utils/team-atoms'
import TaskStateIcon from './TaskStateIcon.vue'

const props = defineProps<{ workspaceId: string; task: TeamTask }>()

const emit = defineEmits<{ moved: [task: TeamTask] }>()

const open = defineModel<boolean>('open', { default: false })

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const teamItems = computed(() =>
  (readValue(readView(teams.value))?.items ?? [])
    .filter(team => team.id !== props.task.team.id)
    .map(team => ({ label: `${team.name} (${team.key})`, value: team.id }))
)

const teamId = ref<string>()

const preview = useAtomAction(previewTaskMoveAtom)

const move = useAtomAction(moveTaskAtom)

watch(open, opened => {
  if (opened) teamId.value = undefined
})

watch(teamId, chosen => {
  preview.value.value = undefined

  if (chosen !== undefined) void preview.run({ task: props.task, teamId: chosen })
})

const shown = computed(() => (teamId.value === undefined || preview.pending.value ? undefined : preview.value.value))

const teamName = computed(() => teamItems.value.find(item => item.value === teamId.value)?.label)

const toast = useToast()

const confirm = () => {
  if (teamId.value === undefined || shown.value === undefined || move.pending.value) return

  return move.run({ task: props.task, teamId: teamId.value }).then(moved => {
    const task = move.value.value

    if (!moved || task === undefined) return

    open.value = false
    toast.add({ title: `${props.task.key} is now ${task.key}`, description: `In ${task.state.name}`, icon: 'i-lucide-check' })
    emit('moved', task)
  })
}
</script>

<template>
  <UModal v-model:open="open" :title="`Move ${task.key} to another Team`" :dismissible="!move.pending.value">
    <template #body>
      <form id="move-task-form" class="space-y-4" @submit.prevent="confirm">
        <UAlert
          v-if="move.failure.value || preview.failure.value"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          :title="move.failure.value ? 'The Task was not moved' : 'The move could not be previewed'"
          :description="move.failure.value || preview.failure.value"
          role="alert"
        />
        <UFormField label="Team" name="move-team" required>
          <USelectMenu
            v-model="teamId"
            :items="teamItems"
            value-key="value"
            placeholder="Choose a Team"
            :search-input="{ placeholder: 'Find a Team…' }"
            class="w-full"
            autofocus
          />
        </UFormField>
        <div v-if="teamId && preview.pending.value" class="space-y-2" aria-busy="true" aria-label="Previewing the move">
          <USkeleton class="h-5 w-40" />
          <USkeleton class="h-5 w-56" />
        </div>
        <dl v-else-if="shown" class="kitman-move-preview" aria-live="polite">
          <dt>New key</dt>
          <dd>
            <span class="font-mono text-muted line-through">{{ task.key }}</span>
            <UIcon name="i-lucide-arrow-right" class="size-3" aria-label="becomes" />
            <span class="font-mono font-semibold">{{ shown.key }}</span>
          </dd>
          <dt>State</dt>
          <dd>
            <TaskStateIcon :state="shown.state" />
            <span>{{ shown.state.name }}</span>
          </dd>
          <dd v-if="shown.triage" class="col-span-2 text-muted">
            It goes to {{ teamName }}’s Triage, for its members to accept.
          </dd>
          <dd class="col-span-2 text-muted">Its old key keeps finding it.</dd>
        </dl>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          type="submit"
          form="move-task-form"
          label="Move"
          icon="i-lucide-arrow-right-left"
          :loading="move.pending.value"
          :disabled="shown === undefined"
          :title="teamId === undefined ? 'Choose a Team first' : preview.failure.value ? 'The move could not be previewed, so it cannot be made' : shown === undefined ? 'Checking what the move changes' : undefined"
        />
      </div>
    </template>
  </UModal>
</template>
