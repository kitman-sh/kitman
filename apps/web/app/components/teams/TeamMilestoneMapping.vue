<script setup lang="ts">
import type { TeamDetail } from '@kitman-sh/sdk/effect'
import { setMilestoneMappingAtom } from '~/utils/team-atoms'
import { milestoneMoves, withMilestone } from '~/utils/workflow-view'

const props = defineProps<{ workspaceId: string; team: TeamDetail }>()

const nothing = 'nothing'

const save = useAtomAction(setMilestoneMappingAtom)

const items = computed(() => [
  { label: 'Nothing', value: nothing },
  ...props.team.states
    .filter(state => state.category !== 'triage')
    .map(state => ({ label: state.name, value: state.id }))
])

const choose = (milestone: (typeof milestoneMoves)[number]['milestone'], value: string) => {
  const stateId = value === nothing ? undefined : value

  if (stateId === props.team.milestoneMapping[milestone]) return

  return save.run({
    workspaceId: props.workspaceId,
    teamId: props.team.id,
    mapping: withMilestone(props.team.milestoneMapping, milestone, stateId)
  })
}
</script>

<template>
  <section aria-labelledby="when-work-moves" class="space-y-3">
    <div>
      <h2 id="when-work-moves" class="text-base font-semibold">When work moves</h2>
      <p class="text-sm text-muted">The state a Task moves to when its Run, ChangeRequest or Release reaches each milestone.</p>
    </div>
    <UAlert
      v-if="save.failure.value"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The change was not saved"
      :description="save.failure.value"
      role="alert"
    />
    <dl class="kitman-workflow-milestones">
      <div v-for="move in milestoneMoves" :key="move.milestone">
        <dt :id="`milestone-${move.milestone}`">{{ move.label }}</dt>
        <dd>
          <USelect
            :model-value="team.milestoneMapping[move.milestone] ?? nothing"
            :items="items"
            class="w-full sm:w-56"
            :aria-labelledby="`milestone-${move.milestone}`"
            :loading="save.pending.value"
            @update:model-value="choose(move.milestone, String($event))"
          />
        </dd>
      </div>
    </dl>
  </section>
</template>
