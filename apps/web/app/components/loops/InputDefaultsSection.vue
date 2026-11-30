<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { taskLoopsAtom } from '~/utils/task-atoms'

/**
 * A Team's or a Project's Input Defaults, for a Loop picked from those that resolve there; a Project's are read in the
 * Team the page has picked, if any, so they show that Team's as inherited.
 */
const props = defineProps<{
  workspaceId: string
  teamId?: string | undefined
  projectId?: string | undefined
  canChange: boolean
}>()

const routeTeam = useRouteTeam(computed(() => props.workspaceId))

const teamId = computed(() => props.teamId ?? (routeTeam.teamId.value === '' ? undefined : routeTeam.teamId.value))

const loops = useAtomValue(() => taskLoopsAtom(props.workspaceId)(teamId.value ?? ''))

const items = computed(() =>
  (readValue(readView(loops.value))?.items ?? []).map(loop => ({ label: loop.title, value: loop.id }))
)

const loopId = ref<string>()
</script>

<template>
  <div class="space-y-3">
    <UFormField label="Loop" help="Values its Runs here take where their own Input leaves a field out.">
      <USelect v-model="loopId" :items="items" class="w-72" placeholder="Pick a Loop" aria-label="The Loop whose Input Defaults to set" />
    </UFormField>
    <LoopsInputDefaults
      v-if="loopId"
      :key="loopId"
      :workspace-id="workspaceId"
      :loop-id="loopId"
      :team-id="teamId"
      :project-id="projectId"
      :can-change="canChange"
    />
  </div>
</template>
