<script setup lang="ts">
import type { TeamDetail } from '@kitman-sh/sdk/effect'
import { setTeamTriageAtom } from '~/utils/team-atoms'
import TeamTriageRotation from './TeamTriageRotation.vue'
import TeamTriageRules from './TeamTriageRules.vue'

const props = defineProps<{ workspaceId: string; team: TeamDetail }>()

const save = useAtomAction(setTeamTriageAtom)

const triage = computed(() => props.team.states.find(state => state.category === 'triage'))

const toggle = (enabled: boolean) => save.run({ workspaceId: props.workspaceId, teamId: props.team.id, enabled })
</script>

<template>
  <section aria-labelledby="team-triage" class="max-w-3xl space-y-6">
    <div>
      <h2 id="team-triage" class="text-base font-semibold">Triage</h2>
      <p class="text-sm text-muted">
        Work from people outside the Team, from Events and from Runs no one launched lands in Triage, where any member
        accepts, declines or snoozes it.
      </p>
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
    <USwitch
      :model-value="triage !== undefined"
      label="Triage new work"
      :description="
        triage === undefined
          ? 'New work goes straight to the state it was made in.'
          : `Turning it off moves the ${triage.taskCount === 1 ? 'Task' : `${triage.taskCount} Tasks`} still in Triage to the default state.`
      "
      :loading="save.pending.value"
      :disabled="save.pending.value"
      @update:model-value="toggle(Boolean($event))"
    />
    <template v-if="triage !== undefined">
      <TeamTriageRotation :workspace-id="workspaceId" :team="team" />
      <TeamTriageRules :workspace-id="workspaceId" :team="team" />
    </template>
  </section>
</template>
