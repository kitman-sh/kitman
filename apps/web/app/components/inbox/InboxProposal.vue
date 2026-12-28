<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import * as Exit from 'effect/Exit'
import { approvalRiskTone } from '~~/shared/types/approvals'
import { decideProposalAtom, proposalAtom } from '~/utils/inbox-atoms'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{ workspaceId: string; userId: string; proposalId: string }>()

const detail = useAtomValue(() => proposalAtom(props.proposalId))

const view = computed(() => readView(detail.value))

const value = computed(() => readValue(view.value))

const latest = computed(() => value.value?.revisions[0])

const checks = computed(() =>
  (value.value?.checks ?? []).filter(check => check.revisionId === undefined || check.revisionId === latest.value?.id)
)

const undecided = computed(() => ['proposed', 'in_review'].includes(value.value?.proposal.status ?? ''))

const awaitsMission = computed(
  () => value.value?.proposal.target.type === 'mission' && value.value.proposal.status === 'approved'
)

const decidable = computed(() => undecided.value || awaitsMission.value)

const approveVariant = useMainActionVariant(decidable)

const filesTask = computed(() => value.value?.proposal.target.type === 'task')

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const teamItems = computed(() => (readValue(readView(teams.value))?.items ?? []).map(team => ({ label: team.name, value: team.id })))

const offeredTeam = computed(() => {
  const teamId = latest.value?.payload.task?.teamId

  return teamItems.value.find(team => team.value === teamId)?.value
})

const chosenTeam = ref<string>()

watch(offeredTeam, teamId => (chosenTeam.value ??= teamId), { immediate: true })

const registry = injectRegistry()

const reload = () => registry.refresh(proposalAtom(props.proposalId))

const decide = useAtomSet(() => decideProposalAtom, { mode: 'promiseExit' })

const pending = ref<'approve' | 'reject'>()

const approveBlocked = computed(() =>
  latest.value === undefined
    ? 'This Proposal has no revision to approve'
    : filesTask.value && chosenTeam.value === undefined
      ? 'Choose a Team first'
      : undefined
)

const failure = ref('')

const toast = useToast()

const send = async (decision: 'approve' | 'reject') => {
  const proposal = value.value?.proposal
  const revision = latest.value

  if (proposal === undefined || revision === undefined || pending.value !== undefined) return

  pending.value = decision
  failure.value = ''

  const exit = await decide({
    userId: props.userId,
    proposal,
    revisionId: revision.id,
    decision,
    ...(filesTask.value && chosenTeam.value !== undefined ? { teamId: chosenTeam.value } : undefined)
  })

  pending.value = undefined

  if (Exit.isFailure(exit)) failure.value = failureMessage(exit.cause)
  else toast.add({ title: decision === 'approve' ? 'Approved' : 'Rejected', color: 'success', icon: 'i-lucide-check' })

  // A mission Proposal can be approved and still fail to be applied.
  reload()
}

const checkColor = { passed: 'success', failed: 'error', warning: 'warning', pending: 'neutral', skipped: 'neutral' } as const
</script>

<template>
  <div v-if="view.state === 'loading'" class="space-y-3" aria-busy="true" aria-label="Loading the Proposal">
    <USkeleton class="h-8 w-2/3" />
    <USkeleton class="h-32" />
  </div>
  <UAlert
    v-else-if="view.state === 'failed'"
    color="error"
    variant="soft"
    icon="i-lucide-circle-alert"
    title="The Proposal could not be read"
    :description="view.message"
    :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
  />
  <article v-else-if="value" class="space-y-5" :aria-label="`Proposal: ${value.proposal.title}`">
    <section class="kitman-inbox-action space-y-3" aria-labelledby="inbox-decision-heading">
      <div class="flex flex-wrap items-center gap-2">
        <h2 id="inbox-decision-heading" class="text-sm font-semibold text-highlighted">Your decision</h2>
        <UBadge :label="value.proposal.status" color="neutral" variant="subtle" />
      </div>
      <UFormField v-if="decidable && filesTask" label="Team" help="The Task is filed in this Team, in its Triage when it has one.">
        <USelect v-model="chosenTeam" :items="teamItems" placeholder="Choose a Team" class="w-64 max-w-full" />
      </UFormField>
      <div v-if="decidable" class="flex flex-wrap gap-2">
        <UButton
          icon="i-lucide-check"
          label="Approve"
          color="success"
          :variant="approveVariant"
          :loading="pending === 'approve'"
          :disabled="pending !== undefined || approveBlocked !== undefined"
          :title="approveBlocked ?? (pending === 'reject' ? 'Wait for the rejection to be recorded' : undefined)"
          @click="send('approve')"
        />
        <UButton
          v-if="undecided"
          icon="i-lucide-x"
          label="Reject"
          color="error"
          variant="soft"
          :loading="pending === 'reject'"
          :disabled="pending !== undefined || latest === undefined"
          :title="latest === undefined ? 'The Proposal has no revision to reject' : pending === 'approve' ? 'Wait for the approval to be recorded' : undefined"
          @click="send('reject')"
        />
      </div>
      <p v-else class="text-sm text-muted">This Proposal is decided.</p>
      <UAlert
        v-if="failure"
        color="error"
        variant="soft"
        :title="awaitsMission ? 'Approved, but it has no Mission yet' : 'The decision was not recorded'"
        :description="failure"
        role="alert"
      />
    </section>

    <header class="space-y-1">
      <div class="flex flex-wrap items-center gap-2">
        <h2 class="text-xl font-semibold text-highlighted">{{ value.proposal.title }}</h2>
        <UBadge
          :label="`${value.proposal.riskLevel} risk`"
          :color="approvalRiskTone(value.proposal.riskLevel)"
          variant="subtle"
        />
      </div>
      <p class="text-sm text-muted">{{ value.proposal.summary }}</p>
    </header>

    <section v-if="latest" class="space-y-2" aria-labelledby="inbox-diff-heading">
      <h3 id="inbox-diff-heading" class="text-sm font-semibold text-highlighted">
        What changes · revision {{ latest.revisionNumber }}
      </h3>
      <p class="text-sm">{{ latest.renderedDiff.summary }}</p>
      <dl class="kitman-inbox-diff">
        <div v-for="section in latest.renderedDiff.sections" :key="section.title">
          <dt>
            {{ section.title }}
            <UBadge :label="section.risk" :color="approvalRiskTone(section.risk)" variant="subtle" size="sm" />
          </dt>
          <dd v-if="section.beforeSummary"><span class="text-muted">Before:</span> {{ section.beforeSummary }}</dd>
          <dd v-if="section.afterSummary"><span class="text-muted">After:</span> {{ section.afterSummary }}</dd>
        </div>
      </dl>
    </section>

    <section v-if="latest?.renderedDiff.refs.length" class="space-y-2" aria-labelledby="inbox-refs-heading">
      <h3 id="inbox-refs-heading" class="text-sm font-semibold text-highlighted">Cites</h3>
      <ul class="space-y-1 text-sm">
        <li v-for="ref in latest.renderedDiff.refs" :key="`${ref.kind}:${ref.id ?? ref.url}`">
          <NuxtLink v-if="ref.url?.startsWith('/')" :to="ref.url">{{ ref.title ?? ref.id }}</NuxtLink>
          <span v-else>{{ ref.title ?? ref.id }}</span>
        </li>
      </ul>
    </section>

    <section class="space-y-2" aria-labelledby="inbox-checks-heading">
      <h3 id="inbox-checks-heading" class="text-sm font-semibold text-highlighted">Checks</h3>
      <ul v-if="checks.length" class="space-y-1 text-sm">
        <li v-for="check in checks" :key="check.id" class="flex flex-wrap items-center gap-2">
          <UBadge :label="check.status" :color="checkColor[check.status]" variant="subtle" size="sm" />
          <span>{{ check.summary }}</span>
        </li>
      </ul>
      <p v-else class="text-sm text-muted">No checks ran.</p>
    </section>
  </article>
</template>
