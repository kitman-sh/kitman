<script setup lang="ts">
import type { TeamDetail } from '@kitman-sh/sdk/effect'
import { setTriageRotationAtom } from '~/utils/team-atoms'
import { moved } from '~/utils/workflow-view'

const props = defineProps<{ workspaceId: string; team: TeamDetail }>()

const save = useAtomAction(setTriageRotationAtom)

const nameOf = (userId: string) => props.team.members.find(member => member.id === userId)?.name ?? 'Former member'

const onDuty = computed(() => props.team.triageRotation.memberIds)

const candidates = computed(() =>
  props.team.members
    .filter(member => !onDuty.value.includes(member.id))
    .map(member => ({ label: member.name, value: member.id }))
)

const adding = ref<string>()

const set = (memberIds: readonly string[] | undefined) =>
  memberIds === undefined || save.pending.value
    ? undefined
    : save.run({ workspaceId: props.workspaceId, teamId: props.team.id, memberIds })

/** Moving a row drops its focus, so the moved member's buttons take it back once the Team is read again. */
const movedMember = ref<{ readonly userId: string; readonly by: -1 | 1; readonly order: string }>()

const move = (userId: string, by: -1 | 1) => {
  const memberIds = moved(onDuty.value, userId, by)

  if (memberIds === undefined) return

  movedMember.value = { userId, by, order: memberIds.join() }
  void set(memberIds)
}

watch(
  onDuty,
  memberIds => {
    if (movedMember.value === undefined || memberIds.join() !== movedMember.value.order) return

    const row = `[data-rotation="${movedMember.value.userId}"]`

    const button =
      document.querySelector<HTMLElement>(`${row} [data-move="${movedMember.value.by}"]:not([disabled])`) ??
      document.querySelector<HTMLElement>(`${row} [data-move]:not([disabled])`)

    button?.focus()
    movedMember.value = undefined
  },
  { flush: 'post' }
)

const takeOff = (userId: string) => {
  document.querySelector<HTMLElement>('[aria-label="Add a member to triage duty"]')?.focus()
  void set(onDuty.value.filter(other => other !== userId))
}

watch(adding, userId => {
  if (userId === undefined) return

  adding.value = undefined
  void set([...onDuty.value, userId])
})
</script>

<template>
  <section aria-labelledby="triage-rotation" class="space-y-3">
    <div>
      <h3 id="triage-rotation" class="text-sm font-semibold">Triage duty</h3>
      <p class="text-sm text-muted">
        A Triage Task nobody is assigned to goes to the member whose turn it is, and the turn passes down the list.
      </p>
    </div>
    <UAlert
      v-if="save.failure.value"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Triage duty was not changed"
      :description="save.failure.value"
      role="alert"
    />
    <ol v-if="onDuty.length > 0" class="kitman-rotation" aria-label="Members on triage duty, in turn">
      <li v-for="(userId, index) in onDuty" :key="userId" :data-rotation="userId">
        <span class="text-muted tabular-nums" aria-hidden="true">{{ index + 1 }}</span>
        <span class="min-w-0 flex-1 truncate">{{ nameOf(userId) }}</span>
        <UBadge v-if="userId === team.triageRotation.next" label="Next" color="primary" variant="soft" size="sm" />
        <UButton
          icon="i-lucide-arrow-up"
          color="neutral"
          variant="ghost"
          size="sm"
          :aria-label="`Move ${nameOf(userId)} up`"
          data-move="-1"
          :disabled="index === 0"
          :title="index === 0 ? 'Already first' : undefined"
          @click="move(userId, -1)"
        />
        <UButton
          icon="i-lucide-arrow-down"
          color="neutral"
          variant="ghost"
          size="sm"
          :aria-label="`Move ${nameOf(userId)} down`"
          data-move="1"
          :disabled="index === onDuty.length - 1"
          :title="index === onDuty.length - 1 ? 'Already last' : undefined"
          @click="move(userId, 1)"
        />
        <UButton
          icon="i-lucide-x"
          color="neutral"
          variant="ghost"
          size="sm"
          :aria-label="`Take ${nameOf(userId)} off triage duty`"
          @click="takeOff(userId)"
        />
      </li>
    </ol>
    <p v-else class="text-sm text-muted">Nobody takes triage duty, so Triage Tasks wait unassigned.</p>
    <USelectMenu
      v-model="adding"
      :items="candidates"
      value-key="value"
      :placeholder="candidates.length === 0 ? 'Every member takes a turn' : 'Add a member…'"
      :loading="save.pending.value"
      aria-label="Add a member to triage duty"
      class="w-full sm:w-64"
    />
  </section>
</template>
