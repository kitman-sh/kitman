<script setup lang="ts">
import type { TeamSelectorItem, Runner } from '@kitman/core'
import { acceptedDeployText } from '@kitman/core/accepted-deploy'
import {
  executionMeaning,
  harnessName,
  runnerReach,
  runnerRepositories,
  sandboxMeaning,
  sandboxUnavailableWarning
} from '~~/shared/types/runner-access'
import {
  runnerCredentialLabel,
  runnerReleaseChannel,
  runnerStateExactTime,
  runnerStateLabel,
  runnerServicesUpdate,
  runnerUpdateDrain,
  runnerUpdateOffer
} from '~~/shared/types/runner-operations'

const props = defineProps<{
  readonly runner: Runner
  readonly workspaceName: string
  readonly teams: readonly TeamSelectorItem[]
  readonly hasMoreTeams: boolean
  readonly canManage: boolean
  readonly canPairAgain: boolean
  readonly me: string | undefined
}>()

const open = defineModel<boolean>('open', { required: true })

const now = useNow({ interval: 60_000 })

const stateLabel = computed(() => runnerStateLabel(props.runner, { now: now.value }))

const emit = defineEmits<{ removed: [name: string]; loadMoreTeams: [] }>()

const workspaceId = useSelectedWorkspaceId()

const mutations = useRunnerOperationsMutations({ workspaceId })

const repoBindings = useRepoBindingsQuery(workspaceId)

const repositories = computed(() => runnerRepositories(props.runner, repoBindings.data.value ?? []))

const teamNames = computed(() => new Map(props.teams.map(team => [team.id, team.name])))

const ownership = computed(() => props.runner.ownership)

const mine = computed(() => ownership.value.kind === 'personal' && ownership.value.ownerUserId === props.me)

const access = computed(() => (ownership.value.kind === 'team' ? undefined : ownership.value.teamAccess))

const accessItems = computed(() => [
  {
    value: 'all',
    label:
      ownership.value.kind === 'personal'
        ? `Every team ${mine.value ? 'you' : 'its owner'} can access`
        : `Every team in ${props.workspaceName}`,
    description: 'Teams added later are included.'
  },
  { value: 'selected', label: 'Only the teams I choose', description: 'It takes work only from the teams ticked below.' }
])

const granted = computed(() => new Set(props.runner.teamGrantIds))

const allGranted = computed(() => props.teams.length > 0 && props.teams.every(team => granted.value.has(team.id)))

const someGranted = computed(() => props.teams.some(team => granted.value.has(team.id)))

const busy = computed(
  () =>
    mutations.rescope.isPending.value ||
    mutations.addTeamGrant.isPending.value ||
    mutations.removeTeamGrant.isPending.value
)

const accessError = ref('')

const accessStatus = ref('')

const name = ref(props.runner.name)

const nameStatus = ref('')

watch(
  () => props.runner.name,
  current => {
    name.value = current
  }
)

const pairingAgain = ref(false)

const updateOffer = computed(() => runnerUpdateOffer(props.runner))

const servicesUpdate = computed(() => runnerServicesUpdate(props.runner, { now: now.value }))

const updateDrain = computed(() => runnerUpdateDrain(props.runner, { now: now.value }))

const releaseChannel = computed(() => runnerReleaseChannel(props.runner))

const updateStatus = ref('')

const automaticUpdatesStatus = ref('')

const sandboxWarnings = computed(() =>
  (props.runner.capabilities.sandboxUnavailable ?? []).map(entry => ({ backend: entry.backend, ...sandboxUnavailableWarning(entry) }))
)

const forgetFeedback = () => {
  pairingAgain.value = false
  updateStatus.value = ''
  automaticUpdatesStatus.value = ''
  mutations.requestUpdate.reset()
  mutations.setAutomaticUpdates.reset()
  accessError.value = ''
  accessStatus.value = ''
  nameStatus.value = ''
  mutations.rename.reset()
  mutations.remove.reset()
}

watch(open, isOpen => {
  if (!isOpen) forgetFeedback()
})

watch(
  () => props.runner.updateDrain !== undefined,
  draining => {
    if (!draining) return
    updateStatus.value = ''
    mutations.requestUpdate.reset()
  }
)

watch(
  () => props.runner.id,
  () => {
    forgetFeedback()
    name.value = props.runner.name
  }
)

const unsaved = 'Kitman could not save the change. Try again.'

const stillShown = (runnerId: string) => props.runner.id === runnerId

async function changeAccess(teamAccess: 'all' | 'selected') {
  if (ownership.value.kind === 'team' || teamAccess === access.value) return

  accessError.value = ''
  accessStatus.value = ''
  const runnerId = props.runner.id

  try {
    await mutations.rescope.mutateAsync({
      runnerId: props.runner.id,
      input: { ownership: { ...ownership.value, teamAccess } }
    })

    if (!stillShown(runnerId)) return

    accessStatus.value =
      teamAccess === 'all' ? 'It now works on every team it can reach.' : 'It now works only on the teams you tick.'
  } catch (error) {
    if (stillShown(runnerId)) accessError.value = error instanceof Error ? error.message : unsaved
  }
}

/** Grants or removes a team on the Runner the action began on, which the panel may have moved off since. */
async function setGrant(runnerId: string, team: TeamSelectorItem, grant: boolean) {
  if (grant) await mutations.addTeamGrant.mutateAsync({ runnerId, teamId: team.id })
  else await mutations.removeTeamGrant.mutateAsync({ runnerId, teamId: team.id })
}

async function toggleTeam(team: TeamSelectorItem, grant: boolean) {
  accessError.value = ''
  accessStatus.value = ''
  const runnerId = props.runner.id

  try {
    await setGrant(runnerId, team, grant)

    if (!stillShown(runnerId)) return

    accessStatus.value = grant ? `Added ${team.name}.` : `Removed ${team.name}.`
  } catch (error) {
    if (stillShown(runnerId)) accessError.value = `${team.name}: ${error instanceof Error ? error.message : unsaved}`
  }
}

async function toggleAll(grant: boolean) {
  accessError.value = ''
  accessStatus.value = ''
  const runnerId = props.runner.id
  const changing = props.teams.filter(team => granted.value.has(team.id) !== grant)
  const failed: string[] = []

  for (const team of changing) {
    try {
      await setGrant(runnerId, team, grant)
    } catch (error) {
      failed.push(`${team.name}: ${error instanceof Error ? error.message : unsaved}`)
    }
  }

  if (!stillShown(runnerId)) return

  if (failed.length > 0) accessError.value = failed.join(' ')
  else accessStatus.value = grant ? 'Added every listed team.' : 'Removed every team.'
}

async function rename() {
  nameStatus.value = ''
  const trimmed = name.value.trim()

  if (trimmed.length === 0 || trimmed === props.runner.name) return

  const runnerId = props.runner.id

  try {
    await mutations.rename.mutateAsync({ runnerId: props.runner.id, name: trimmed })

    if (stillShown(runnerId)) nameStatus.value = `Renamed to ${trimmed}.`
  } catch {
    // The mutation error renders beside the name field.
  }
}

async function setAutomaticUpdates(automaticUpdates: boolean) {
  automaticUpdatesStatus.value = ''
  const runnerId = props.runner.id

  try {
    await mutations.setAutomaticUpdates.mutateAsync({ runnerId: props.runner.id, automaticUpdates })

    if (!stillShown(runnerId)) return

    automaticUpdatesStatus.value = automaticUpdates ? 'It updates automatically.' : 'It updates only when you tell it to.'
  } catch {
    // The mutation error renders beside the switch.
  }
}

async function updateNow() {
  updateStatus.value = ''
  const runnerId = props.runner.id

  try {
    const { version, switchingNow } = await mutations.requestUpdate.mutateAsync({ runnerId: props.runner.id })

    if (!stillShown(runnerId)) return

    updateStatus.value =
      switchingNow === true
        ? `Told ${props.runner.name} to switch to kitman ${version} now. The work it still runs goes back to the queue for a Runner to take.`
        : `Told ${props.runner.name} to update to kitman ${version}. It takes no new work, and switches once its work in flight finishes; after 5 minutes it waits only for running checks and deploy commands.`
  } catch {
    // The mutation error renders beside the button.
  }
}

async function remove() {
  const removed = props.runner.name

  try {
    await mutations.remove.mutateAsync({ runnerId: props.runner.id })
    open.value = false
    emit('removed', removed)
  } catch {
    // The mutation error renders beside the remove button.
  }
}
</script>

<template>
  <USlideover
    v-model:open="open"
    :title="runner.name"
    :description="`${ownership.kind === 'personal' ? (mine ? 'Your machine' : 'Someone’s personal machine') : ownership.kind === 'team' ? 'Team runner' : 'Shared runner'} · ${stateLabel}`"
    :ui="{ content: 'w-full sm:max-w-xl', body: 'space-y-8' }"
  >
    <template #body>
      <p v-if="!canManage" class="text-sm text-muted">
        {{ ownership.kind === 'personal' ? 'Only its owner or a workspace admin can change this runner.' : 'Only a workspace admin can change this runner.' }}
      </p>

      <section aria-labelledby="runner-state-heading" class="space-y-2">
        <h3 id="runner-state-heading" class="text-base font-semibold text-highlighted" :title="runnerStateExactTime(runner)">{{ stateLabel }}</h3>
        <p class="text-sm text-muted">{{ runnerCredentialLabel(runner) }}</p>
        <ul v-if="runner.state.kind === 'needs_attention'" class="space-y-2">
          <li v-for="problem in runner.state.problems" :key="`${problem.code}:${problem.runnerReplicaId ?? ''}`" class="text-sm">
            <p class="text-error">{{ problem.message }}</p>
            <p class="text-muted">{{ problem.fix }}</p>
          </li>
        </ul>
        <template v-if="servicesUpdate">
          <p class="text-sm">{{ servicesUpdate.text }}</p>
          <ul v-if="servicesUpdate.waitingFor.length > 0 || servicesUpdate.others" class="list-disc pl-5 text-sm">
            <li v-for="run in servicesUpdate.waitingFor" :key="run.runId">
              <NuxtLink :to="`/runs/${run.runId}`" class="underline">{{ run.label }}</NuxtLink>
            </li>
            <li v-if="servicesUpdate.others">{{ servicesUpdate.others }}</li>
          </ul>
        </template>
        <template v-if="updateDrain || updateOffer">
          <template v-if="updateDrain">
            <p class="text-sm">{{ updateDrain.text }}</p>
            <ul v-if="updateDrain.waitingFor.length > 0 || updateDrain.others" class="list-disc pl-5 text-sm">
              <li v-for="run in updateDrain.waitingFor" :key="run.runId">
                <NuxtLink :to="`/runs/${run.runId}`" class="underline">{{ run.label }}</NuxtLink>
              </li>
              <li v-if="updateDrain.others">{{ updateDrain.others }}</li>
            </ul>
          </template>
          <p v-if="updateOffer" class="text-sm">{{ updateOffer.text }}</p>
          <UButton
            v-if="updateOffer?.updateNow && canManage && !updateStatus"
            label="Update now"
            icon="i-lucide-download"
            color="neutral"
            variant="outline"
            :loading="mutations.requestUpdate.isPending.value"
            @click="updateNow"
          />
          <template v-if="(updateDrain?.switchNow || updateOffer?.switchNow) && canManage && !updateStatus">
            <p class="text-sm text-muted">
              Switching now stops the work it still runs and puts it back in the queue for a Runner to take.
            </p>
            <UButton
              label="Switch now"
              icon="i-lucide-download"
              color="neutral"
              variant="outline"
              :loading="mutations.requestUpdate.isPending.value"
              @click="updateNow"
            />
          </template>
          <p v-if="mutations.requestUpdate.error.value" role="alert" class="text-sm text-error">{{ mutations.requestUpdate.error.value.message }}</p>
          <p v-else-if="updateStatus" role="status" class="text-sm text-success">{{ updateStatus }}</p>
        </template>
      </section>

      <section aria-labelledby="runner-access-heading" class="space-y-4">
        <div>
          <h3 id="runner-access-heading" class="text-base font-semibold text-highlighted">What it can work on</h3>
          <p class="mt-1 text-sm text-muted">{{ runnerReach(runner, { workspaceName, teamNames, me }) }}</p>
        </div>

        <dl class="runner-facts">
          <div><dt>Workspace</dt><dd>{{ workspaceName }}</dd></div>
          <div>
            <dt>Repositories</dt>
            <dd>
              <template v-if="repositories.length > 0">
                {{ repositories.map(binding => `${binding.owner}/${binding.name}`).join(', ') }}
              </template>
              <template v-else>None linked to the teams it works on.</template>
            </dd>
          </div>
        </dl>
        <p class="text-sm text-muted">
          In each team it works on, it can clone and push to that team's linked repositories, using the credentials
          on the machine.
        </p>

        <template v-if="ownership.kind !== 'team'">
          <URadioGroup
            :model-value="access"
            :items="accessItems"
            :disabled="!canManage || busy"
            legend="Teams"
            @update:model-value="value => changeAccess(value === 'selected' ? 'selected' : 'all')"
          />

          <fieldset v-if="access === 'selected'" class="space-y-2" :disabled="!canManage || busy" aria-describedby="runner-grant-meaning">
            <legend class="text-sm font-medium text-highlighted">Teams it works on</legend>
            <p id="runner-grant-meaning" class="text-sm text-muted">
              Ticking a team is a team grant: the runner may take that team's work. It gives no person access to
              anything.
            </p>
            <UCheckbox
              :model-value="allGranted ? true : someGranted ? 'indeterminate' : false"
              label="Select all"
              @update:model-value="toggleAll($event === true)"
            />
            <div class="space-y-2 border-l border-default pl-4">
              <UCheckbox
                v-for="team in teams"
                :key="team.id"
                :model-value="granted.has(team.id)"
                :label="team.name"
                @update:model-value="toggleTeam(team, $event === true)"
              />
            </div>
            <UButton
              v-if="hasMoreTeams"
              label="Show more teams"
              size="xs"
              color="neutral"
              variant="ghost"
              @click="emit('loadMoreTeams')"
            />
          </fieldset>
        </template>
        <p v-if="accessError" role="alert" class="text-sm text-error">{{ accessError }}</p>
        <RunnerSavedStatus v-else-if="accessStatus" :text="accessStatus" />
      </section>

      <section aria-labelledby="runner-machine-heading" class="space-y-4">
        <div>
          <h3 id="runner-machine-heading" class="text-base font-semibold text-highlighted">On the machine</h3>
          <p class="mt-1 text-sm text-muted">
            The runner reports these from the machine. Install or sign in to a tool there and it shows up here within a
            minute; <code>kitman runner doctor</code> on the machine lists what is missing.
          </p>
        </div>
        <dl class="runner-facts">
          <div>
            <dt>kitman</dt>
            <dd>{{ runner.version ?? 'Not reported yet.' }}</dd>
          </div>
          <div>
            <dt>Release channel</dt>
            <dd>
              {{ releaseChannel.channel }}: {{ releaseChannel.meaning }}
              <NuxtLink to="/settings/general#release-channel" class="underline">Workspace settings</NuxtLink> choose it.
            </dd>
          </div>
          <div>
            <dt>Coding agents</dt>
            <dd>{{ runner.capabilities.harnesses.map(harness => harnessName(harness)).join(', ') || 'None found' }}</dd>
          </div>
          <div>
            <dt>How agents run</dt>
            <dd>
              <p v-for="backend in runner.capabilities.executionBackends ?? []" :key="backend">{{ executionMeaning(backend) }}</p>
              <p v-if="(runner.capabilities.executionBackends ?? []).length === 0">Not reported yet.</p>
            </dd>
          </div>
          <div>
            <dt>Sandbox</dt>
            <dd>
              <template v-if="runner.role !== 'deploy'">
                <p v-for="backend in runner.capabilities.sandboxBackends" :key="backend">{{ sandboxMeaning(backend) }}</p>
              </template>
              <p v-if="runner.role === 'deploy'">None. Its deploys run on the machine itself, with everything its user can reach.</p>
              <p v-else-if="runner.capabilities.sandboxBackends.length === 0">None. Agents' commands are not isolated from the machine.</p>
            </dd>
          </div>
          <div v-if="runner.capabilities.acceptedDeploys !== undefined">
            <dt>Deploys its machine accepts</dt>
            <dd>
              <p v-for="deploy in runner.capabilities.acceptedDeploys" :key="acceptedDeployText(deploy)" class="break-words">
                {{ acceptedDeployText(deploy) }}
              </p>
              <p v-if="runner.capabilities.acceptedDeploys.length === 0">None, so it refuses every deploy.</p>
              <p>Change them on the machine, with <code>kitman runner deploys</code>.</p>
            </dd>
          </div>
        </dl>
        <UAlert
          v-for="warning in sandboxWarnings"
          :key="warning.backend"
          color="warning"
          variant="soft"
          icon="i-lucide-triangle-alert"
          :title="warning.title"
          :description="`${warning.reason} ${warning.fix}`"
        />
        <RunnerDefaultHarness :runner="runner" :can-choose="canManage" />
        <RunnerHarnessHolds :runner="runner" :can-clear="canManage" />
        <RunnerEmbedders :runner="runner" />
        <template v-if="!runner.container">
          <USwitch
            :model-value="runner.automaticUpdates"
            :disabled="!canManage"
            :loading="mutations.setAutomaticUpdates.isPending.value"
            label="Update automatically"
            description="It moves to each newer release on its channel this control plane serves by itself. It keeps taking queued work meanwhile, and no running Step is cut."
            @update:model-value="setAutomaticUpdates"
          />
          <p v-if="mutations.setAutomaticUpdates.error.value" role="alert" class="text-sm text-error">
            {{ mutations.setAutomaticUpdates.error.value.message }}
          </p>
          <RunnerSavedStatus v-else-if="automaticUpdatesStatus" :text="automaticUpdatesStatus" />
        </template>
      </section>

      <RunnerSettings v-if="runner.settings" :runner="runner" :settings="runner.settings" :can-manage="canManage" :me="me" />

      <RunnerAutomaticWorkload :runner="runner" />

      <section v-if="canManage" aria-labelledby="runner-name-heading" class="space-y-3">
        <h3 id="runner-name-heading" class="text-base font-semibold text-highlighted">Name</h3>
        <form class="flex gap-2" @submit.prevent="rename">
          <UInput v-model="name" aria-label="Runner name" class="min-w-0 flex-1" maxlength="120" />
          <UButton
            type="submit"
            label="Rename"
            color="neutral"
            variant="outline"
            :loading="mutations.rename.isPending.value"
            :disabled="name.trim().length === 0 || name.trim() === runner.name"
            :title="name.trim().length === 0 ? 'Name the Runner first' : name.trim() === runner.name ? 'Type a new name first' : undefined"
          />
        </form>
        <p v-if="mutations.rename.error.value" role="alert" class="text-sm text-error">{{ mutations.rename.error.value.message }}</p>
        <RunnerSavedStatus v-else-if="nameStatus" :text="nameStatus" />
      </section>

      <section v-if="canPairAgain" aria-labelledby="runner-pair-heading" class="space-y-3 border-t border-default pt-6">
        <h3 id="runner-pair-heading" class="text-base font-semibold text-highlighted">Pair again</h3>
        <p class="text-sm text-muted">
          Gives {{ runner.name }} a new key on the machine that runs the command and revokes its old one. Use it when its
          credential is missing or refused, or to move it to another machine.
        </p>
        <PairMachine v-if="pairingAgain" :target="{ kind: 'runner', runnerId: runner.id }" />
        <UButton v-else label="Pair again" icon="i-lucide-link" color="neutral" variant="outline" @click="pairingAgain = true" />
      </section>

      <section v-if="canManage" aria-labelledby="runner-remove-heading" class="space-y-3 border-t border-default pt-6">
        <h3 id="runner-remove-heading" class="text-base font-semibold text-highlighted">Remove runner</h3>
        <p class="text-sm text-muted">
          Kitman stops sending work to {{ runner.name }} and removes it from this list. The machine stays signed in; pair it
          again to bring it back.
        </p>
        <div class="flex flex-wrap gap-2">
          <CommonConfirmAction
            label="Remove runner"
            icon="i-lucide-trash-2"
            :confirm-label="`Remove ${runner.name}, so it gets no more work`"
            size="md"
            variant="outline"
            :loading="mutations.remove.isPending.value"
            @confirm="remove"
          />
        </div>
        <p v-if="mutations.remove.error.value" role="alert" class="text-sm text-error">{{ mutations.remove.error.value.message }}</p>
      </section>
    </template>
  </USlideover>
</template>

<style scoped>
.runner-facts {
  display: grid;
  gap: 0.75rem;
  font-size: 0.875rem;
}

.runner-facts dt {
  color: var(--ui-text-muted);
}

.runner-facts dd {
  color: var(--ui-text-highlighted);
}
</style>
