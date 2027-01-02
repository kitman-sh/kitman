<script setup lang="ts">
import type { TeamDetail } from '@kitman-sh/sdk/effect'
import { updateTeamAtom } from '~/utils/team-atoms'
import { teamKeyProblem } from '~/utils/team-key'
import { teamChange } from '~/utils/team-settings'
import TeamEmbedderSettings from './TeamEmbedderSettings.vue'

const props = defineProps<{ workspaceId: string; team: TeamDetail }>()

const save = useAtomAction(updateTeamAtom)

const name = ref(props.team.name)

const key = ref(props.team.key)

const description = ref(props.team.description ?? '')

const closed = ref(props.team.visibility === 'private')

const toast = useToast()

const keyError = computed(
  () => teamKeyProblem(key.value) ?? (save.failureTag.value === 'TeamKeyTaken' ? save.failure.value : undefined)
)

const otherFailure = computed(() =>
  save.failure.value && save.failureTag.value !== 'TeamKeyTaken' ? save.failure.value : ''
)

const change = computed(() =>
  teamChange(props.team, {
    name: name.value,
    key: key.value,
    description: description.value,
    visibility: closed.value ? 'private' : 'workspace'
  })
)

const saveBlocked = computed(() =>
  Object.keys(change.value).length === 0
    ? 'Change something first'
    : name.value.trim().length === 0
      ? 'Name the Team first'
      : teamKeyProblem(key.value)
)

watch(
  () => props.team,
  team => {
    name.value = team.name
    key.value = team.key
    description.value = team.description ?? ''
    closed.value = team.visibility === 'private'
  }
)

const submit = () => {
  if (saveBlocked.value !== undefined) return

  return save.run({ workspaceId: props.workspaceId, teamId: props.team.id, change: change.value }).then(done => {
    if (done) toast.add({ title: 'Team saved', color: 'success', icon: 'i-lucide-circle-check' })
  })
}
</script>

<template>
  <form class="space-y-5" aria-label="General" @submit.prevent="submit">
    <UAlert
      v-if="otherFailure"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Team was not saved"
      :description="otherFailure"
      role="alert"
    />
    <UFormField label="Name" name="team-name" required :error="name.trim().length === 0 ? 'A Team needs a name.' : undefined">
      <UInput v-model="name" class="w-full" />
    </UFormField>
    <UFormField
      label="Key"
      name="team-key"
      help="New Task keys start with it; the old key stays with this Team."
      :error="keyError"
    >
      <UInput
        :model-value="key"
        class="w-full"
        @update:model-value="key = String($event).toUpperCase()"
      />
    </UFormField>
    <UFormField label="Description" name="team-description">
      <UTextarea v-model="description" class="w-full" :rows="3" />
    </UFormField>
    <UFormField
      name="team-private"
      help="Only its members see the Team, its Tasks, repositories, Memory, Runs and Transcripts. Members invite others."
    >
      <USwitch v-model="closed" label="Private" />
    </UFormField>
    <UButton type="submit" label="Save" :loading="save.pending.value" :disabled="saveBlocked !== undefined" :title="saveBlocked" />
  </form>
  <TeamEmbedderSettings :workspace-id="workspaceId" :team="team" class="mt-6" />
</template>
