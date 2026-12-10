<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  acceptMissionProposalAtom,
  missionProposalsAtom,
  rejectMissionProposalAtom,
  type MissionProposalItem
} from '~/utils/mission-proposals'
import { teamsAtom } from '~/utils/team-atoms'
import MissionProposalScope from '~/components/missions/MissionProposalScope.vue'

const props = defineProps<{ workspaceId: string; visionId: string }>()

const proposals = useAtomValue(() => missionProposalsAtom(props.visionId))

const view = computed(() => readView(proposals.value))

const rankOf = (item: MissionProposalItem) => item.revision.payload.mission?.rank ?? Number.MAX_SAFE_INTEGER

const items = computed(() => (readValue(view.value)?.items ?? []).toSorted((a, b) => rankOf(a) - rankOf(b)))

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const teamNames = computed(
  () => new Map((readValue(readView(teams.value))?.items ?? []).map(team => [team.id, team.name]))
)

const accept = useAtomAction(acceptMissionProposalAtom)

const reject = useAtomAction(rejectMissionProposalAtom)

const pending = computed(() => accept.pending.value || reject.pending.value)

const failure = computed(() => accept.failure.value || reject.failure.value)

const of = (item: MissionProposalItem) => ({ workspaceId: props.workspaceId, visionId: props.visionId, item })
</script>

<template>
  <section class="space-y-3" aria-labelledby="vision-mission-proposals">
    <h2 id="vision-mission-proposals" class="kitman-section-title">Proposed {{ missionCopy.plural }}</h2>
    <UAlert
      v-if="failure"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Not decided"
      :description="failure"
      role="alert"
    />
    <p v-if="view.state === 'failed'" class="text-sm text-muted">The proposed {{ missionCopy.plural }} could not be read.</p>
    <p v-else-if="items.length === 0" class="text-sm text-muted">No {{ missionCopy.plural }} proposed for this Vision.</p>
    <ol v-else class="space-y-3" :aria-label="`Proposed ${missionCopy.plural}`">
      <li
        v-for="item in items"
        :key="item.proposal.id"
        class="space-y-2 rounded-md border border-default p-3"
        data-testid="mission-proposal"
      >
        <template v-if="item.revision.payload.mission">
          <div class="flex flex-wrap items-center gap-2">
            <UBadge :label="`#${item.revision.payload.mission.rank}`" color="neutral" variant="outline" />
            <span class="flex-1 font-medium">{{ item.revision.payload.mission.name }}</span>
            <UButton
              size="xs"
              icon="i-lucide-check"
              label="Accept"
              :aria-label="`Accept ${item.revision.payload.mission.name}`"
              :disabled="pending"
              :title="pending ? 'Wait until the decision is recorded' : undefined"
              @click="accept.run(of(item))"
            />
            <UButton
              v-if="item.proposal.status !== 'approved'"
              size="xs"
              color="neutral"
              variant="outline"
              icon="i-lucide-x"
              label="Reject"
              :aria-label="`Reject ${item.revision.payload.mission.name}`"
              :disabled="pending"
              :title="pending ? 'Wait until the decision is recorded' : undefined"
              @click="reject.run(of(item))"
            />
          </div>
          <p class="text-sm">{{ item.revision.payload.mission.promise }}</p>
          <MissionProposalScope
            :mission="item.revision.payload.mission"
            :team-name="teamNames.get(item.revision.payload.mission.teamId)"
          />
        </template>
      </li>
    </ol>
  </section>
</template>
