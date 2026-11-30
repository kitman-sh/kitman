<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { deriveTeamKey } from '@kitman/tasks/domain'
import { readValue, readView } from '~/utils/kitman-atoms'
import { createTeamAtom, teamsAtom } from '~/utils/team-atoms'
import { teamKeyProblem } from '~/utils/team-key'

const props = defineProps<{ workspaceId: string }>()

const open = defineModel<boolean>('open', { required: true })

const create = useAtomAction(createTeamAtom)

const name = ref('')

const key = ref('')

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const takenKeys = computed(() => new Set((readValue(readView(teams.value))?.items ?? []).map(team => team.key)))

const generatedKey = computed(() => (name.value.trim().length === 0 ? undefined : deriveTeamKey(name.value, takenKeys.value)))

// The Teams listed here can miss keys the server counts as taken, such as a private Team's.
const keyHelp = computed(() => {
  if (key.value.length > 0) return `Starts Task keys, like ${key.value}-12.`

  if (generatedKey.value === undefined) return 'Starts Task keys. Made from the name if left empty.'

  return `Starts Task keys, like ${generatedKey.value}-12. The server may change it if the key is already used.`
})

const keyProblem = computed(() => (key.value.length === 0 ? undefined : teamKeyProblem(key.value)))

const keyError = computed(() => keyProblem.value ?? (create.failureTag.value === 'TeamKeyTaken' ? create.failure.value : undefined))

const otherFailure = computed(() =>
  create.failure.value && create.failureTag.value !== 'TeamKeyTaken' ? create.failure.value : ''
)

const canCreate = computed(() => name.value.trim().length > 0 && keyProblem.value === undefined)

const reset = () => {
  name.value = ''
  key.value = ''
}

const submit = () => {
  if (!canCreate.value) return

  return create
    .run({
      workspaceId: props.workspaceId,
      team: { name: name.value.trim(), ...(key.value.length === 0 ? undefined : { key: key.value }) }
    })
    .then(created => {
      if (!created) return

      reset()
      open.value = false
    })
}
</script>

<template>
  <UModal v-model:open="open" title="Create Team" :dismissible="!create.pending.value">
    <template #body>
      <form id="create-team-form" class="space-y-5" @submit.prevent="submit">
        <UAlert
          v-if="otherFailure"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="The Team was not created"
          :description="otherFailure"
          role="alert"
        />
        <UFormField label="Name" name="team-name" required>
          <UInput v-model="name" autofocus class="w-full" placeholder="e.g. Platform" />
        </UFormField>
        <UFormField label="Key" name="team-key" hint="Optional" :help="keyHelp" :error="keyError">
          <UInput
            :model-value="key"
            class="w-full"
            :placeholder="generatedKey ?? 'Made from the name'"
            @update:model-value="key = String($event).toUpperCase()"
          />
        </UFormField>
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" :disabled="create.pending.value" :title="create.pending.value ? 'Wait until the Team is created' : undefined" @click="open = false" />
      <UButton
        type="submit"
        form="create-team-form"
        label="Create Team"
        :loading="create.pending.value"
        :disabled="!canCreate"
        :title="name.trim().length === 0 ? 'Name the Team first' : keyProblem"
      />
    </template>
  </UModal>
</template>
