<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { PolicyBlockSummary, PolicyName } from '@kitman/core'
import { servesTeam } from '@kitman/core/browser'
import { runnersAtom } from '~/utils/inbox-atoms'
import { readValue, readView } from '~/utils/kitman-atoms'
import { runnersWithoutApiKey } from '~/utils/policies'
import { policiesAtom, policyChangeAtom, type SettingsPolicyScope } from '~/utils/settings-atoms'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{
  readonly workspaceId: string
  /** A Team's page, which shows the Workspace's blocks locked; without one or empty, the Workspace's page. */
  readonly teamId?: string
  /** Whether the actor is a Workspace owner or admin, who may change any policy. */
  readonly workspaceAdmin: boolean
}>()

const pageTeam = computed(() => props.teamId || undefined)

const registry = injectRegistry()

const policies = useAtomValue(() => policiesAtom(props.workspaceId)(pageTeam.value ?? ''))

const view = computed(() => readView(policies.value))

const reloadPolicies = () => registry.refresh(policiesAtom(props.workspaceId)(pageTeam.value ?? ''))

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const teamList = computed(() => readValue(readView(teams.value))?.items ?? [])

const teamName = (teamId: string) => teamList.value.find(team => team.id === teamId)?.name ?? 'this Team'

const scopeLabel = computed(() => (pageTeam.value === undefined ? 'the Workspace' : teamName(pageTeam.value)))

const canChange = computed(
  () =>
    props.workspaceAdmin ||
    (pageTeam.value !== undefined && teamList.value.some(team => team.id === pageTeam.value && team.isMember))
)

const pageScope = computed<SettingsPolicyScope>(() =>
  pageTeam.value === undefined ? { level: 'workspace' } : { teamId: pageTeam.value }
)

const blocks = computed<readonly PolicyBlockSummary[]>(() => readValue(view.value)?.items ?? [])

const workspaceBlock = (policy: PolicyName) =>
  blocks.value.find(item => item.policy === policy && item.level === 'workspace')

const ownBlock = (policy: PolicyName) =>
  blocks.value.find(item =>
    pageTeam.value === undefined
      ? item.policy === policy && item.level === 'workspace'
      : item.policy === policy && item.level === 'team' && item.teamId === pageTeam.value
  )

const lockedByWorkspace = (policy: PolicyName) =>
  pageTeam.value !== undefined && workspaceBlock(policy) !== undefined

const isOn = (policy: PolicyName) => !lockedByWorkspace(policy) && ownBlock(policy) === undefined

const actorName = useActorName(() => props.workspaceId)

const definitions: readonly { readonly policy: PolicyName; readonly label: string; readonly description: string }[] = [
  {
    policy: 'webSearch',
    label: 'Web search',
    description: "Web search runs at the model's maker, so Egress cannot see it."
  },
  {
    policy: 'subscriptions',
    label: 'Subscription logins',
    description: 'Switched off, every agent Step needs an API key.'
  }
]

const runnersKey = computed(() =>
  canChange.value && !lockedByWorkspace('subscriptions') ? props.workspaceId : ''
)

const runners = useAtomValue(() => runnersAtom(runnersKey.value))

const runnersView = computed(() => readView(runners.value))

const reloadRunners = () => {
  if (runnersKey.value !== '') registry.refresh(runnersAtom(runnersKey.value))
}

const activeRunners = computed(() =>
  (readValue(runnersView.value)?.items ?? []).filter(
    runner =>
      runner.status === 'active' &&
      runner.role !== 'deploy' &&
      (pageTeam.value === undefined || servesTeam(runner, pageTeam.value))
  )
)

const unkeyedRunners = computed(() => runnersWithoutApiKey(readValue(runnersView.value)?.items ?? [], pageTeam.value))

const { run, failure } = useAtomAction(policyChangeAtom)

const { busy, send, sending, waitReason } = useSender()

const confirmingSubscriptions = ref(false)

const page = computed(() => `${props.workspaceId}/${pageTeam.value ?? ''}`)

watch(page, () => {
  confirmingSubscriptions.value = false
  failure.value = ''
})

watch(canChange, allowed => {
  if (!allowed) confirmingSubscriptions.value = false
})

watch(
  () => lockedByWorkspace('subscriptions'),
  locked => {
    if (locked) confirmingSubscriptions.value = false
  }
)

const switchId = (policy: PolicyName) => `policy-switch-${policy}`

const focusSwitch = (policy: PolicyName) => nextTick(() => document.getElementById(switchId(policy))?.focus())

const switchDisabled = (policy: PolicyName) =>
  !canChange.value || lockedByWorkspace(policy) || busy.value || view.value.state !== 'ready'

const switchTitle = (policy: PolicyName) => {
  if (lockedByWorkspace(policy)) return 'Blocked by the Workspace'

  if (!canChange.value)
    return pageTeam.value === undefined
      ? "Only Workspace owners and admins change the Workspace's policies."
      : "Only the Team's members and Workspace owners and admins change its policies."

  if (view.value.state !== 'ready') return 'Wait until the policies are read'

  return waitReason(policy)
}

const applyChange = async (policy: PolicyName, kind: 'block' | 'unblock') => {
  const askedOn = page.value

  confirmingSubscriptions.value = false

  const saved = await send(policy, () =>
    run({
      kind,
      workspaceId: props.workspaceId,
      scope: pageScope.value,
      policy
    })
  )

  if (saved) return

  if (page.value !== askedOn) {
    failure.value = ''

    return
  }

  const focusMovedOn = document.activeElement !== null && document.activeElement !== document.body

  if (!focusMovedOn) await focusSwitch(policy)
}

const toggle = (policy: PolicyName, next: boolean) => {
  if (switchDisabled(policy)) return

  failure.value = ''

  if (policy === 'subscriptions' && !next) {
    confirmingSubscriptions.value = true

    return
  }

  confirmingSubscriptions.value = false

  return applyChange(policy, next ? 'unblock' : 'block')
}

const keepSubscriptions = () => {
  confirmingSubscriptions.value = false

  return focusSwitch('subscriptions')
}

const confirmSubscriptionsOff = () => {
  if (runnersView.value.state === 'loading' || busy.value) return

  return applyChange('subscriptions', 'block')
}

const confirmDisabledReason = computed(() => {
  if (runnersView.value.state === 'loading') return 'Reading the Runners'

  return waitReason('subscriptions')
})

const runnerSandbox = (runner: (typeof unkeyedRunners.value)[number]) =>
  runner.appliedSettings?.sandbox ?? runner.settings?.sandbox
</script>

<template>
  <section id="policies" class="kitman-settings-section min-w-0" aria-labelledby="policies-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="policies-heading">Policies</h2>
        <p>
          Switch capabilities off for every Run of {{ scopeLabel }}. A block holds from each Run's next Step on, and no
          level below can lift it. Every change is in the audit log.
        </p>
      </div>
    </div>
    <div v-if="view.state === 'loading'" class="space-y-2" role="status" aria-label="Reading the policies">
      <USkeleton v-for="index in 2" :key="index" class="h-12" />
    </div>
    <UAlert
      v-if="view.state === 'failed' || view.state === 'stale'"
      class="mb-3"
      :color="view.state === 'failed' ? 'error' : 'warning'"
      variant="soft"
      icon="i-lucide-circle-alert"
      :title="view.state === 'failed' ? 'The policies could not be read' : 'Showing the policies as last read'"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reloadPolicies }]"
      role="alert"
    />
    <dl
      v-if="view.state === 'ready' || view.state === 'stale'"
      class="kitman-settings-rows kitman-settings-rows-detail"
    >
      <div v-for="item in definitions" :key="item.policy" class="flex-wrap">
        <dt>
          <strong>{{ item.label }}</strong>
          <span>{{ item.description }}</span>
          <span v-if="lockedByWorkspace(item.policy)" class="inline-flex items-center gap-1 text-muted">
            <UIcon name="i-lucide-lock" class="size-3.5 shrink-0" aria-hidden="true" />
            Blocked by the Workspace. Change it in the Workspace's settings.
          </span>
          <span v-else-if="ownBlock(item.policy)?.blockedByActorId" class="text-muted">
            Blocked by {{ actorName(ownBlock(item.policy)!.blockedByActorId!, ownBlock(item.policy)!.blockedByActorType) }}
            <template v-if="ownBlock(item.policy)?.blockedAt">
              · <CommonTimestamp :at="ownBlock(item.policy)!.blockedAt!" />
            </template>
          </span>
        </dt>
        <dd>
          <USwitch
            :id="switchId(item.policy)"
            :model-value="isOn(item.policy)"
            :aria-label="item.label"
            :disabled="switchDisabled(item.policy)"
            :title="switchTitle(item.policy)"
            :loading="sending(item.policy)"
            @update:model-value="value => toggle(item.policy, value)"
          />
        </dd>
        <div
          v-if="item.policy === 'subscriptions' && confirmingSubscriptions"
          class="basis-full space-y-3 border-t border-default pt-3"
          @keydown.esc.stop="keepSubscriptions"
        >
          <div v-if="runnersView.state === 'loading'" role="status" class="space-y-2" aria-label="Reading the Runners">
            <p class="text-xs text-muted">Checking which Runners have an API key…</p>
            <USkeleton class="h-6 w-48" />
          </div>
          <UAlert
            v-else-if="runnersView.state === 'failed'"
            color="warning"
            variant="soft"
            icon="i-lucide-triangle-alert"
            title="Could not check which Runners have an API key"
            :description="runnersView.message"
            :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reloadRunners }]"
            role="status"
          />
          <div v-else-if="unkeyedRunners.length > 0" class="space-y-1.5" role="status">
            <p class="text-xs font-medium text-warning">
              These Runners have no API key and will not take Steps while subscription logins are off:
            </p>
            <ul class="list-disc space-y-0.5 pl-5 text-xs">
              <li v-for="runner in unkeyedRunners" :key="runner.id">
                <strong class="font-medium">{{ runner.name }}</strong>
                <span v-if="runnerSandbox(runner)" class="text-muted"> · {{ runnerSandbox(runner) }}</span>
              </li>
            </ul>
          </div>
          <p v-else-if="activeRunners.length > 0" class="text-xs text-muted" role="status">
            Every active Runner here has an API key.
          </p>
          <p v-else class="text-xs text-muted" role="status">
            No active Runners here yet.
          </p>
          <CommonConfirmPrompt
            confirm-label="Switch off subscription logins"
            note="Applies from each Run's next Step."
            :loading="sending('subscriptions')"
            :disabled="runnersView.state === 'loading' || busy"
            :disabled-reason="confirmDisabledReason"
            @confirm="confirmSubscriptionsOff"
            @keep="keepSubscriptions"
          />
        </div>
      </div>
    </dl>
    <p v-if="pageTeam === undefined && !workspaceAdmin" class="mt-3 text-sm text-muted">
      Only Workspace owners and admins change the Workspace's policies.
    </p>
    <p v-else-if="pageTeam !== undefined" class="mt-3 text-sm text-muted">
      <template v-if="!canChange">Only the Team's members and Workspace owners and admins change its policies. </template>
      The Workspace's blocks apply here too, and change in the Workspace's settings.
    </p>
    <UAlert v-if="failure" class="mt-3" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
  </section>
</template>
