<script setup lang="ts">
import type { TeamDetail } from '@kitman-sh/sdk/effect'
import { addTeamMemberAtom, removeTeamMemberAtom } from '~/utils/team-atoms'

const props = defineProps<{ workspaceId: string; team: TeamDetail }>()

const add = useAtomAction(addTeamMemberAtom)

const remove = useAtomAction(removeTeamMemberAtom)

const chosen = ref<string>()

const addBlocked = computed(() => (chosen.value ? undefined : 'Choose a Workspace member first'))

const removing = ref('')

const candidates = computed(() => props.team.nonMembers.map(person => ({ label: person.name, value: person.id })))

const lastMember = computed(() => props.team.members.length === 1)

const removalBlocked = computed(() => props.team.visibility === 'private' && lastMember.value)

const removeConsequence = (member: TeamDetail['members'][number]) => {
  const onTriageDuty = props.team.triageRotation.memberIds.includes(member.id)

  if (props.team.visibility === 'private')
    return onTriageDuty
      ? `Remove ${member.name} from triage duty and ${props.team.name}, which they will no longer see`
      : `Remove ${member.name}, who will no longer see ${props.team.name}`

  if (lastMember.value)
    return `Remove ${member.name}${onTriageDuty ? ' from triage duty' : ''}, leaving ${props.team.name} with no members`

  return onTriageDuty
    ? `Remove ${member.name} from ${props.team.name} and its triage duty`
    : `Remove ${member.name} from ${props.team.name}; they can join it again`
}

const membershipNote = computed(() => {
  const everyoneIn = candidates.value.length === 0

  if (props.team.visibility === 'private')
    return `Only members see ${props.team.name} and add people to it.${everyoneIn ? ' Everyone in this Workspace is a member.' : ''}`

  return everyoneIn
    ? `Anyone in this Workspace can join ${props.team.name}, and everyone has. A removed member can join again.`
    : `Anyone in this Workspace can join ${props.team.name} from the Teams page, or be added here.`
})

const failure = computed(() => add.failure.value || remove.failure.value)

const addChosen = () => {
  if (chosen.value === undefined) return

  return add.run({ workspaceId: props.workspaceId, teamId: props.team.id, userId: chosen.value }).then(done => {
    if (done) chosen.value = undefined
  })
}

const removeMember = (userId: string) => {
  removing.value = userId

  return remove.run({ workspaceId: props.workspaceId, teamId: props.team.id, userId }).then(() => {
    removing.value = ''
  })
}
</script>

<template>
  <div class="space-y-5">
    <UAlert
      v-if="failure"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Membership did not change"
      :description="failure"
      role="alert"
    />
    <p class="text-sm text-muted" data-membership-note>{{ membershipNote }}</p>
    <form v-if="candidates.length > 0" class="flex flex-col gap-2 sm:flex-row" @submit.prevent="addChosen">
      <USelectMenu
        v-model="chosen"
        :items="candidates"
        value-key="value"
        aria-label="Workspace member to add"
        placeholder="Choose a Workspace member"
        class="w-full sm:w-72"
      />
      <UButton type="submit" label="Add" icon="i-lucide-user-plus" :loading="add.pending.value" :disabled="addBlocked !== undefined" :title="addBlocked" />
    </form>
    <p v-if="team.members.length === 0" class="text-sm text-muted">No members yet.</p>
    <ul v-else class="kitman-resource-ledger" aria-label="Members">
      <li v-for="member in team.members" :key="member.id" class="kitman-resource-row">
        <div class="kitman-resource-copy">
          <h3 class="kitman-resource-title">{{ member.name }}</h3>
          <p class="kitman-resource-description">{{ member.email }}</p>
        </div>
        <div class="kitman-resource-actions">
          <template v-if="removalBlocked">
            <span :id="`last-member-${member.id}`" class="text-xs text-muted">
              The last member of a private Team cannot be removed.
            </span>
            <UButton
              label="Remove"
              :aria-label="`Remove ${member.name}`"
              :aria-describedby="`last-member-${member.id}`"
              color="neutral"
              variant="outline"
              disabled
            />
          </template>
          <CommonConfirmAction
            v-else
            label="Remove"
            :aria-label="`Remove ${member.name}`"
            :confirm-label="removeConsequence(member)"
            :warning="lastMember ? `${member.name} is its only member.` : undefined"
            size="md"
            color="neutral"
            variant="outline"
            :loading="removing === member.id"
            :disabled="removing.length > 0"
            :disabled-reason="removing === member.id ? undefined : 'Wait until the other member is removed'"
            @confirm="removeMember(member.id)"
          />
        </div>
      </li>
    </ul>
  </div>
</template>
