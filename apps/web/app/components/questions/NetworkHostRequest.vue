<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { networkHostReaches, refuseNetworkHost, type NetworkHostReach } from '@kitman/core/network-host'
import { isWorkspaceAdmin } from '~~/shared/types/settings'
import { readValue, readView } from '~/utils/kitman-atoms'
import type { NetworkHostRequestView } from '~/utils/questionnaire'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{ readonly request: NetworkHostRequestView; readonly pending?: boolean }>()

const emit = defineEmits<{ answer: [value: string] }>()

const headingId = useId()

const session = useAuthSessionQuery(computed(() => props.request.workspaceId))

const personId = useSignedInPersonId(computed(() => props.request.workspaceId))

const admin = computed(() => isWorkspaceAdmin(session.data.value))

const teams = useAtomValue(() => teamsAtom(props.request.workspaceId))

const inTeam = computed(() =>
  (readValue(readView(teams.value))?.items ?? []).some(team => team.id === props.request.teamId && team.isMember)
)

/** Unknown until the session is read, when Kitman itself refuses who may not. */
const mayAnswer = computed(() => {
  if (session.data.value === undefined) return true

  const { eligibleMemberIds, allowWorkspaceAdmins } = props.request.responders

  return (personId.value !== undefined && eligibleMemberIds.includes(personId.value)) || (allowWorkspaceAdmins && admin.value)
})

const mayAllow: Record<NetworkHostReach['level'], () => boolean> = {
  run: () => true,
  repository: () => true,
  team: () => admin.value || inTeam.value,
  workspace: () => admin.value
}

/** Where the Question does not offer it, as Kitman can open no ChangeRequest there. */
const unofferedRepository = {
  value: 'This repository',
  touches: "For every Run's agent Steps and checks in it.",
  takes: 'Takes a ChangeRequest that adds the host to its kitman.config.ts, so it cannot be chosen here.',
  disabled: true
}

const levels = computed(() => {
  const [run, ...wider] = networkHostReaches
    .filter(({ answer }) => props.request.answers.includes(answer))
    .map(reach => {
      const allowed = mayAllow[reach.level]()

      return {
        value: reach.answer,
        touches: reach.touches,
        takes: allowed || !('takes' in reach) ? undefined : reach.takes,
        disabled: !allowed || !mayAnswer.value
      }
    })

  const offered = wider.some(({ value }) => value === unofferedRepository.value)

  return (run === undefined ? [] : [run, ...(offered ? [] : [unofferedRepository]), ...wider]).map(level => ({
    ...level,
    label: level.value
  }))
})

const chosen = ref<string>(networkHostReaches[0].answer)

const variant = useMainActionVariant(mayAnswer)

const waits = computed(() => props.pending === true || !mayAnswer.value)

const responders = 'Only who requested the Run, or a Workspace owner or admin, may answer this.'

const waitReason = computed(() =>
  mayAnswer.value ? (props.pending ? 'Wait for your answer to be sent' : undefined) : responders
)

const answer = (value: string) => {
  if (!waits.value) emit('answer', value)
}

const root = useTemplateRef<HTMLElement>('root')

defineExpose({ focus: () => root.value?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus() })
</script>

<template>
  <section ref="root" class="kitman-question kitman-host-request" :aria-labelledby="headingId">
    <h3 :id="headingId" class="font-semibold text-highlighted">An agent asks to reach a host</h3>
    <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
      <dt class="text-muted">Host</dt>
      <dd class="font-mono font-medium text-highlighted [overflow-wrap:anywhere]" data-host>{{ request.host }}</dd>
      <dt class="text-muted">Step</dt>
      <dd class="font-mono [overflow-wrap:anywhere]" data-host-step>{{ request.stepKey }}</dd>
    </dl>
    <figure class="grid gap-1 text-sm">
      <figcaption class="text-muted">In the agent's words</figcaption>
      <blockquote class="border-s-2 border-accented ps-3 [overflow-wrap:anywhere]">{{ request.reason }}</blockquote>
    </figure>
    <URadioGroup
      v-model="chosen"
      legend="Allow it for"
      variant="card"
      :items="levels"
      :disabled="waits"
      :ui="{ item: 'bg-default', label: 'font-semibold' }"
    >
      <template #description="{ item }">
        <span class="block" :data-host-level="item.value">
          {{ item.touches }}
          <span v-if="item.takes" class="block font-medium text-default">{{ item.takes }}</span>
        </span>
      </template>
    </URadioGroup>
    <p class="text-sm text-muted">
      The agent works on meanwhile. If the host's address is private, no answer here opens it: list it as private in the
      repository's kitman.config.ts.
    </p>
    <p v-if="!mayAnswer" class="text-sm text-muted" data-question-read-only>{{ responders }}</p>
    <div class="kitman-question-submit">
      <UButton
        label="Allow"
        icon="i-lucide-check"
        :variant="variant"
        :loading="pending"
        :disabled="waits"
        :title="waitReason"
        @click="answer(chosen)"
      />
      <UButton
        label="Refuse"
        icon="i-lucide-x"
        color="neutral"
        variant="outline"
        :disabled="waits"
        :title="waitReason"
        @click="answer(refuseNetworkHost)"
      />
    </div>
  </section>
</template>
