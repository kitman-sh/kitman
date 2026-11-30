<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TeamList } from '@kitman-sh/sdk/effect'
import { readView } from '~/utils/kitman-atoms'
import { joinTeamAtom, leaveTeamAtom, teamsAtom } from '~/utils/team-atoms'

type Team = TeamList['items'][number]

const props = defineProps<{ workspaceId: string }>()

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const view = computed(() => readView(teams.value))

const join = useAtomAction(joinTeamAtom)

const leave = useAtomAction(leaveTeamAtom)

const acting = ref('')

const actionFailure = computed(() => join.failure.value || leave.failure.value)

const toggleMembership = (team: Team) => {
  acting.value = team.id

  return (team.isMember ? leave : join).run({ workspaceId: props.workspaceId, teamId: team.id }).then(() => {
    acting.value = ''
  })
}

const memberCount = (count: number) => (count === 1 ? '1 member' : `${count} members`)

const lastMember = (team: Team) => team.memberCount === 1

const leaveConsequence = (team: Team) => {
  if (team.visibility === 'private') return `Leave ${team.name}, which only its members can add you back to`

  return lastMember(team) ? `Leave ${team.name}, leaving it with no members` : `Leave ${team.name}; you can join it again`
}
</script>

<template>
  <div class="space-y-3">
    <UAlert
      v-if="actionFailure"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Membership did not change"
      :description="actionFailure"
      role="alert"
    />
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Teams">
      <USkeleton v-for="index in 3" :key="index" class="h-16" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Teams could not be read"
      :description="view.message"
    />
    <p v-else-if="view.value.items.length === 0" class="py-4 text-sm text-muted">No Teams yet.</p>
    <ol v-else class="kitman-resource-ledger" aria-label="Teams">
      <li v-for="team in view.value.items" :key="team.id" class="kitman-resource-row">
        <div class="kitman-resource-copy">
          <p class="kitman-resource-kicker">{{ team.key }}</p>
          <h3 class="kitman-resource-title">
            <NuxtLink :to="`/work/teams/${encodeURIComponent(team.key)}`">{{ team.name }}</NuxtLink>
          </h3>
          <p class="kitman-resource-description">
            {{ memberCount(team.memberCount) }}<template v-if="team.description"> · {{ team.description }}</template>
          </p>
        </div>
        <div class="kitman-resource-actions">
          <UBadge v-if="team.isMember" color="primary" variant="soft" label="Member" />
          <template v-if="team.isMember && team.visibility === 'private' && lastMember(team)">
            <span :id="`last-member-${team.id}`" class="text-xs text-muted">
              The last member of a private Team cannot leave it.
            </span>
            <UButton
              label="Leave"
              :aria-label="`Leave ${team.name}`"
              :aria-describedby="`last-member-${team.id}`"
              color="neutral"
              variant="outline"
              disabled
            />
          </template>
          <CommonConfirmAction
            v-else-if="team.isMember"
            label="Leave"
            :aria-label="`Leave ${team.name}`"
            :confirm-label="leaveConsequence(team)"
            :warning="lastMember(team) ? 'You are its only member.' : undefined"
            size="md"
            color="neutral"
            variant="outline"
            :loading="acting === team.id"
            :disabled="acting.length > 0"
            :disabled-reason="acting === team.id ? undefined : 'Wait for the other membership change to finish'"
            @confirm="toggleMembership(team)"
          />
          <UButton
            v-else
            label="Join"
            :aria-label="`Join ${team.name}`"
            color="primary"
            variant="soft"
            :loading="acting === team.id"
            :disabled="acting.length > 0"
            :title="acting.length > 0 && acting !== team.id ? 'Wait for the other membership change to finish' : undefined"
            @click="toggleMembership(team)"
          />
        </div>
      </li>
    </ol>
  </div>
</template>
