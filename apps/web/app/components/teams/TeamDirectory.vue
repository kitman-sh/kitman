<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TeamList } from '@kitman-sh/sdk/effect'
import { readView } from '~/utils/kitman-atoms'
import { joinTeamAtom, leaveTeamAtom, teamDirectoryAtom } from '~/utils/team-atoms'

type Team = TeamList['items'][number]

const props = defineProps<{ workspaceId: string }>()

const teams = useAtomValue(() => teamDirectoryAtom(props.workspaceId))

const view = computed(() => readView(teams.value))

const join = useAtomAction(joinTeamAtom)

const leave = useAtomAction(leaveTeamAtom)

const acting = ref('')

const actionFailure = computed(() => join.failure.value || leave.failure.value)

const toggleMembership = (team: Team) => {
  acting.value = team.id

  return (team.isMember ? leave : join).run({ workspaceId: props.workspaceId, teamId: team.id }).then(changed => {
    acting.value = ''

    return changed
  })
}

const memberCount = (count: number) => (count === 1 ? '1 member' : `${count} members`)

const openTaskCount = (count: number) => (count === 1 ? '1 open Task' : `${count} open Tasks`)

const lastMember = (team: Team) => team.memberCount === 1

const leaveConsequence = (team: Team) => {
  if (team.visibility === 'private') return `Leave ${team.name}, which only its members can add you back to`

  return lastMember(team) ? `Leave ${team.name}, leaving it with no members` : `Leave ${team.name}; you can join it again`
}

const leaving = ref('')

const leaveBlocked = (team: Team) =>
  team.visibility === 'private' && lastMember(team) ? 'The last member of a private Team cannot leave it.' : undefined

const waitReason = 'Wait for the other membership change to finish'

const teamMenu = (team: Team) => {
  const blocked = leaveBlocked(team) ?? (acting.value.length > 0 ? waitReason : undefined)

  return [
    [
      {
        label: 'Leave',
        icon: 'i-lucide-log-out',
        color: 'error' as const,
        disabled: blocked !== undefined,
        ...(blocked === undefined ? undefined : { description: blocked }),
        onSelect: () => {
          leaving.value = team.id
        }
      }
    ]
  ]
}

const keepTeam = (team: Team) => {
  leaving.value = ''

  return nextTick(() => document.querySelector<HTMLElement>(`[data-team-actions="${team.id}"]`)?.focus())
}

const confirmLeave = async (team: Team) => {
  const left = await toggleMembership(team)

  // Another row's prompt, opened while this one was sent, stays open.
  if (!left || leaving.value !== team.id) return

  await keepTeam(team)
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
            {{ memberCount(team.memberCount) }} · {{ openTaskCount(team.openTaskCount) }}<template v-if="team.description"> · {{ team.description }}</template>
          </p>
        </div>
        <div class="kitman-resource-actions">
          <CommonConfirmPrompt
            v-if="leaving === team.id"
            :confirm-label="leaveConsequence(team)"
            :warning="lastMember(team) ? 'You are its only member.' : undefined"
            :loading="acting === team.id"
            :disabled="acting.length > 0"
            :disabled-reason="acting === team.id ? undefined : waitReason"
            @confirm="confirmLeave(team)"
            @keep="keepTeam(team)"
          />
          <UDropdownMenu v-else-if="team.isMember" :items="teamMenu(team)">
            <UButton
              icon="i-lucide-ellipsis"
              size="sm"
              color="neutral"
              variant="ghost"
              :aria-label="`Actions for ${team.name}`"
              :data-team-actions="team.id"
              :loading="acting === team.id"
            />
          </UDropdownMenu>
          <UButton
            v-else
            label="Join"
            :aria-label="`Join ${team.name}`"
            color="primary"
            variant="soft"
            :loading="acting === team.id"
            :data-team-actions="team.id"
            :disabled="acting.length > 0"
            :title="acting.length > 0 && acting !== team.id ? waitReason : undefined"
            @click="toggleMembership(team)"
          />
        </div>
      </li>
    </ol>
  </div>
</template>
