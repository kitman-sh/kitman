<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { RepoBinding } from '@kitman/core'
import { onboardingTask } from '@kitman/core/repository-onboarding'
import { taskPath } from '~~/shared/types/canonical-routes'
import { readValue, readView } from '~/utils/kitman-atoms'
import { repositoryReadinessAtom } from '~/utils/settings-atoms'
import { createTaskAtom } from '~/utils/task-atoms'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{ readonly workspaceId: string; readonly repoBinding: RepoBinding }>()

const readiness = useAtomValue(() => repositoryReadinessAtom(props.workspaceId)(props.repoBinding.id))

const offered = computed(() => readValue(readView(readiness.value))?.checks === 'none')

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const teamItems = computed(() =>
  (readValue(readView(teams.value))?.items ?? []).map(team => ({ label: team.name, value: team.id }))
)

const chosenTeam = ref<string>()

const teamId = computed(() => props.repoBinding.teamId ?? chosenTeam.value ?? teamItems.value[0]?.value)

const repository = computed(() => `${props.repoBinding.owner}/${props.repoBinding.name}`)

const { run, pending, failure, value: filed } = useAtomAction(createTaskAtom)

function file() {
  if (teamId.value === undefined) return

  return run({
    workspaceId: props.workspaceId,
    task: { teamId: teamId.value, repoBindingId: props.repoBinding.id, ...onboardingTask(props.repoBinding) }
  })
}
</script>

<template>
  <div v-if="filed" class="text-sm" role="status">
    <NuxtLink :to="taskPath(filed.key)" class="font-medium">{{ filed.key }} filed</NuxtLink>.
    A Build of it makes {{ repository }} ready for agents.
  </div>
  <div v-else-if="offered" class="flex flex-wrap items-center gap-2 text-sm" role="status">
    <span>
      Kitman can't check {{ repository }} yet: it has no kitman.config.ts and no lint, typecheck or test task.
    </span>
    <USelect
      v-if="repoBinding.teamId === undefined && teamItems.length > 1"
      v-model="chosenTeam"
      :items="teamItems"
      :placeholder="teamItems[0]?.label"
      size="sm"
      :aria-label="`Team to file the Task for ${repository} in`"
    />
    <UButton
      label="File a Task to make it ready for agents"
      size="sm"
      color="neutral"
      variant="outline"
      :loading="pending"
      :disabled="teamId === undefined"
      :title="teamId === undefined ? 'Add a Team to file it in' : undefined"
      @click="file"
    />
    <span v-if="failure" class="text-error" role="alert">Not filed: {{ failure }}</span>
  </div>
</template>
