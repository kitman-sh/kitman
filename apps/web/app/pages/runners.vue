<script setup lang="ts">
import type { PairingTarget, Runner } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  harnessName,
  pairingOffers,
  runnerCanManage,
  runnerReach,
  sandboxName
} from '~~/shared/types/runner-access'
import { runnerReleaseChannel } from '~~/shared/types/runner-operations'
import { chosenTeamId } from '~/utils/route-team'
import { orderedRunners, runnerActivityView, runnerHealthWords } from '~/utils/runners'

const selectedWorkspaceId = useSelectedWorkspaceId()

const runners = useRunnerOperationsQuery(selectedWorkspaceId)

const activity = useRunnerActivityQuery(selectedWorkspaceId)

const authSession = useAuthSessionQuery(selectedWorkspaceId)

const workspaceAdmin = useSettingsAdminEnabled(authSession)

const signedInUserId = useSignedInPersonId(selectedWorkspaceId)

const workspaceDirectory = useWorkspaceDirectoryQuery(
  computed(() => (selectedWorkspaceId.value ? [selectedWorkspaceId.value] : []))
)

const teamDirectory = useTeamDirectoryQuery(selectedWorkspaceId)

const now = useNow({ interval: 30_000 })

const runnerItems = computed(() => runners.data.value?.items ?? [])

const rows = computed(() =>
  orderedRunners(runnerItems.value).map(runner => ({
    runner,
    health: runnerHealthWords(runner, now.value),
    ...runnerActivityView(activity.data.value, runner.id)
  }))
)

const offline = computed(() => runnerItems.value.filter(runner => runner.status === 'active' && runner.state.kind === 'offline').length)

const attention = computed(() => runnerItems.value.filter(runner => runner.state.kind === 'needs_attention').length)

const workspaceName = computed(
  () => workspaceDirectory.data.value?.find(workspace => workspace.id === selectedWorkspaceId.value)?.name ?? 'this workspace'
)

const workspaceTeams = computed(() => teamDirectory.data.value ?? [])

const teamNames = computed(() => new Map(workspaceTeams.value.map(team => [team.id, team.name])))

const sharedTeamItems = computed(() => workspaceTeams.value.map(team => ({ label: team.name, value: team.id })))

const sharedTeamId = computed(() => chosenTeamId(sharedDraft.teamId, workspaceTeams.value))

const sharedTeamName = computed(() => teamNames.value.get(sharedTeamId.value) ?? 'the team you choose')

const route = useRoute()

const router = useRouter()

const openRunnerId = computed({
  get: () => (RuntimeType.isString(route.query.runner) ? route.query.runner : undefined),
  set: (runner: string | undefined) => router.replace({ query: { ...route.query, runner } })
})

const openRunner = computed(() => runnerItems.value.find(runner => runner.id === openRunnerId.value))

// Keeps the panel mounted while it closes, so it can still report a removal.
const shownRunner = ref<Runner>()

watch(
  openRunner,
  runner => {
    if (runner) shownRunner.value = runner
  },
  { immediate: true }
)

const canManage = (runner: Runner) => runnerCanManage(runner, { me: signedInUserId.value, admin: workspaceAdmin.value })

const offers = computed(() => pairingOffers({ me: signedInUserId.value, admin: workspaceAdmin.value }))

function runnerOwnerLabel(runner: Runner) {
  if (runner.ownership.kind === 'team') return 'Team runner'

  if (runner.ownership.kind === 'workspace') return 'Shared runner'

  return runner.ownership.ownerUserId === signedInUserId.value ? 'Your machine' : 'Someone’s personal machine'
}

const pairingOpen = ref(route.hash === '#pair')

watch(
  () => route.hash,
  hash => {
    if (hash === '#pair') pairingOpen.value = true
  }
)

function runnerRemoved(name: string) {
  runnerAnnouncement.value = `${name} was removed. Kitman sends it no more work.`
}

const sharedPairingOpen = ref(false)

const sharedPairingInvoker = shallowRef<HTMLElement>()

const sharedDraft = reactive({ name: '', labels: '', teamId: '' })

const sharedTarget = shallowRef<PairingTarget>()

const sharedPairingFailed = ref(false)

const runnerAnnouncement = ref('')

const sharedDraftValid = computed(() => sharedDraft.name.trim().length > 0 && sharedTeamId.value.length > 0)

watch(selectedWorkspaceId, () => {
  Object.assign(sharedDraft, { name: '', labels: '', teamId: '' })
  sharedTarget.value = undefined
  sharedPairingOpen.value = false
})

useSeoMeta({ title: 'Runners' })

definePageMeta({ layout: 'dashboard' })

const runnerTools = (runner: Runner) =>
  [
    runner.capabilities.harnesses.map(harnessName).join(', ') || 'No Harness',
    `sandbox ${runner.capabilities.sandboxBackends.map(sandboxName).join(', ') || 'none'}`
  ].join(' · ')

function openSharedPairing(event: MouseEvent) {
  sharedPairingInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  sharedTarget.value = undefined
  sharedPairingFailed.value = false
  sharedPairingOpen.value = true
}

function backToSharedForm() {
  sharedTarget.value = undefined
  sharedPairingFailed.value = false
}

function restoreSharedPairingFocus() {
  nextTick(() => sharedPairingInvoker.value?.focus())
}

/** The shared Runner starts with the team chosen for it. */
function mintSharedPairing() {
  if (!sharedDraftValid.value) return

  const labels = sharedDraft.labels
    .split(',')
    .map(label => label.trim())
    .filter(Boolean)

  sharedTarget.value = {
    kind: 'shared',
    name: sharedDraft.name.trim(),
    ownership: { kind: 'workspace', teamAccess: 'selected' },
    ...(labels.length === 0 ? undefined : { labels }),
    teamId: sharedTeamId.value
  }
}
</script>

<template>
  <div class="contents">
    <UDashboardPanel id="runners">
      <template #body>
        <div class="kitman-page kitman-control-page">
          <header class="kitman-page-heading">
            <div>
              <h1>Runners</h1>
            </div>
            <div class="kitman-page-actions">
              <UButton v-if="offers.shared && workspaceTeams.length > 0" icon="i-lucide-cloud" label="Shared Runner" color="neutral" variant="outline" @click="openSharedPairing" />
              <UButton icon="i-lucide-laptop" label="Pair a machine" @click="pairingOpen = true" />
            </div>
          </header>

          <p class="max-w-prose text-sm text-muted">
            Runners are the machines that run your Agents. Each one works only on the teams it can reach; open one to
            see and change what it can do.
          </p>
          <UAlert v-if="runnerAnnouncement" color="success" variant="soft" icon="i-lucide-circle-check" :description="runnerAnnouncement" close @update:open="runnerAnnouncement = ''" />
          <div v-if="runners.isPending.value" class="space-y-3" aria-label="Loading Runners" aria-busy="true"><USkeleton v-for="item in 3" :key="item" class="h-12" /></div>
          <UAlert v-else-if="runners.isError.value" color="error" variant="soft" title="Runners failed to load" :description="runners.error.value?.message"><template #actions><UButton label="Retry" color="error" variant="outline" @click="runners.refetch()" /></template></UAlert>
          <div v-else-if="runnerItems.length === 0" class="kitman-empty-ledger" role="status">
            <div>
              <UIcon name="i-lucide-server" />
              <strong>No Runners yet</strong>
              <p>Agents need a machine to run on. Pair yours with one command<template v-if="offers.shared">, or pair a shared Runner for CI, a server, a container or a cluster</template>.</p>
            </div>
          </div>
          <template v-else>
            <UAlert v-if="attention" color="error" variant="soft" icon="i-lucide-heart-pulse" title="Some Runners need attention" :description="`${attention} Runner${attention === 1 ? ' has a problem' : 's have problems'} only a person can fix.`" />
            <UAlert v-if="offline" color="warning" variant="soft" icon="i-lucide-wifi-off" title="Some Runners are offline" :description="`${offline} Runner${offline === 1 ? ' is' : 's are'} not checking in. Work waits until a Runner that serves its team is online.`" />
            <UAlert v-if="activity.isError.value" color="warning" variant="soft" icon="i-lucide-circle-alert" title="Kitman could not read what Runners are working on" :description="activity.data.value ? 'Load and work below are from the last read that succeeded.' : 'Load and work show as unknown until a read succeeds.'"><template #actions><UButton label="Retry" color="warning" variant="outline" @click="activity.refetch()" /></template></UAlert>
            <div class="kitman-plan-table-wrap">
              <table class="kitman-plan-table kitman-runner-table">
                <caption class="sr-only">Runners, yours first, then shared ones, online first</caption>
                <thead>
                  <tr>
                    <th scope="col">Runner</th>
                    <th scope="col">Health</th>
                    <th scope="col" class="kitman-plan-wide">Harnesses</th>
                    <th scope="col" class="kitman-runner-load">Load</th>
                    <th scope="col" class="kitman-plan-wide">Working on</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="{ runner, health, load, work, summary } in rows" :key="runner.id">
                    <th scope="row">
                      <button type="button" class="kitman-plan-row-link kitman-runner-open" :aria-label="`${canManage(runner) ? 'Manage' : 'Details for'} ${runner.name}`" @click="openRunnerId = runner.id">{{ runner.name }}</button>
                      <span class="kitman-plan-sub">{{ runnerOwnerLabel(runner) }}</span>
                      <span class="kitman-plan-sub">{{ runnerReach(runner, { workspaceName, teamNames, me: signedInUserId }) }}</span>
                      <span class="kitman-plan-sub">kitman {{ runner.version ?? 'version not reported' }}, {{ runnerReleaseChannel(runner).channel }} channel</span>
                      <template v-if="runner.state.kind === 'needs_attention'">
                        <span v-for="problem in runner.state.problems" :key="`${problem.code}:${problem.runnerReplicaId ?? ''}`" class="kitman-plan-sub text-error">{{ problem.message }} {{ problem.fix }}</span>
                      </template>
                      <span class="kitman-plan-sub kitman-runner-phone">{{ load.label }}</span>
                      <span class="kitman-plan-sub kitman-runner-narrow">{{ runnerTools(runner) }}</span>
                      <span class="kitman-plan-sub kitman-runner-narrow">{{ summary }}</span>
                    </th>
                    <td><UBadge :color="health.tone" variant="subtle" :label="health.label" /></td>
                    <td class="kitman-plan-wide kitman-runner-wrap">{{ runnerTools(runner) }}</td>
                    <td class="kitman-runner-load">
                      <UProgress v-if="'capacity' in load" :model-value="load.filled" :max="load.capacity" :color="load.tone" size="sm" :get-value-label="() => `${runner.name} load`" :get-value-text="() => load.label" />
                      <span class="kitman-plan-sub">{{ load.label }}</span>
                    </td>
                    <td class="kitman-plan-wide kitman-runner-wrap">
                      <span v-for="line in work" :key="line" class="block">{{ line }}</span>
                      <span v-if="work.length === 0" class="text-muted">{{ summary }}</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>

          <RunnerPanel
            v-if="shownRunner"
            :open="openRunner !== undefined"
            :runner="shownRunner"
            :workspace-name="workspaceName"
            :teams="workspaceTeams"
            :has-more-teams="teamDirectory.hasMore.value"
            :can-manage="canManage(shownRunner)"
            :can-pair-again="offers.again(shownRunner)"
            :me="signedInUserId"
            @update:open="!$event && (openRunnerId = undefined)"
            @removed="runnerRemoved"
            @load-more-teams="teamDirectory.loadMore()"
          />

          <RunnerQuotaSection />
        </div>
      </template>
    </UDashboardPanel>

    <UModal v-model:open="pairingOpen" title="Pair a machine" description="Your machine runs Agents as you, on the teams you can access." :ui="{ content: 'w-full sm:max-w-xl', description: 'pe-8' }">
      <template #body>
        <PairMachine />
      </template>
    </UModal>

    <UModal
      v-model:open="sharedPairingOpen"
      title="Pair a shared Runner"
      description="One code and one command give a server, a container or a cluster this Runner's own credential."
      :ui="{ content: 'w-full sm:max-w-xl' }"
      @after:leave="restoreSharedPairingFocus"
    >
      <template #body>
        <PairMachine v-if="sharedTarget" :target="sharedTarget" @update:failed="sharedPairingFailed = $event" />
        <form v-else id="pair-shared-runner-form" class="space-y-5" @submit.prevent="mintSharedPairing">
          <UFormField label="Runner name" required :error="sharedDraft.name.length > 0 && sharedDraft.name.trim().length === 0 ? 'Enter a Runner name.' : undefined"><UInput v-model="sharedDraft.name" autofocus class="w-full" placeholder="e.g. Platform build runner" /></UFormField>
          <UFormField label="Labels" hint="Optional, comma separated"><UInput v-model="sharedDraft.labels" class="w-full" placeholder="e.g. linux, build" /></UFormField>
          <UFormField label="Starts with team" required><USelect v-model="sharedDraft.teamId" :items="sharedTeamItems" placeholder="Choose a team" class="w-full" /></UFormField>
          <UAlert color="neutral" variant="subtle" title="Starts with one team" :description="`The runner works only on ${sharedTeamName} until you add more teams to it. A shared Runner takes agent Steps only once it can enforce a sandbox.`" />
        </form>
      </template>
      <template #footer>
        <UButton v-if="sharedTarget && sharedPairingFailed" label="Back" icon="i-lucide-arrow-left" color="neutral" variant="ghost" @click="backToSharedForm" />
        <UButton v-else :label="sharedTarget ? 'Done' : 'Cancel'" color="neutral" variant="ghost" @click="sharedPairingOpen = false" />
        <UButton v-if="!sharedTarget" form="pair-shared-runner-form" type="submit" label="Show the pairing command" icon="i-lucide-server-cog" :disabled="!sharedDraftValid" :title="sharedDraftValid ? undefined : 'Name the Runner and choose its team first'" />
      </template>
    </UModal>
  </div>
</template>
