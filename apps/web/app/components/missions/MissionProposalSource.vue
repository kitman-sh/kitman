<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { proposalRevisionAtom } from '~/utils/mission-proposals'
import { teamsAtom } from '~/utils/team-atoms'
import MissionProposalScope from './MissionProposalScope.vue'

const props = defineProps<{ workspaceId: string; proposalId: string; revision: number }>()

const detail = useAtomValue(() => proposalRevisionAtom(`${props.proposalId}@${props.revision}`))

const mission = computed(() => readValue(readView(detail.value))?.revisions[0]?.payload.mission)

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const teamName = computed(() => {
  const teamId = mission.value?.teamId

  return (readValue(readView(teams.value))?.items ?? []).find(team => team.id === teamId)?.name
})
</script>

<template>
  <section v-if="mission" class="space-y-2" aria-labelledby="mission-proposal-source">
    <h2 id="mission-proposal-source" class="kitman-section-title">Scope</h2>
    <MissionProposalScope :mission="mission" :team-name="teamName" />
  </section>
</template>
