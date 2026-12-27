<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { DeployTargetState, RepoBinding } from '@kitman/core'
import { DeployTargetName } from '@kitman/core/deploy'
import { guard } from '@kitman/core/schema'
import { formatKitmanDate } from '~~/shared/types/date-format'
import DeployTargetRunners from '~/components/releases/DeployTargetRunners.vue'
import { isRunnerReport, runnerRoleWords } from '~/utils/deploy-targets'
import { runnersAtom } from '~/utils/inbox-atoms'
import { readInTurn, readValue, readView } from '~/utils/kitman-atoms'
import { deployTargetRunnersChangeAtom, deployTargetsAtom, deployTargetsChangeAtom } from '~/utils/settings-atoms'

/** A repository's ordered Deploy Targets, and any other a Deploy named, each with what it runs. */
const props = defineProps<{
  readonly workspaceId: string
  readonly repoBindings: readonly RepoBinding[]
  /** Whether the person is a Workspace owner or admin, who alone change the list and name a target's Runners. */
  readonly canChange: boolean
}>()

const registry = injectRegistry()

const repoBindingId = ref('')

watch(
  () => props.repoBindings,
  bindings => {
    if (!bindings.some(binding => binding.id === repoBindingId.value)) repoBindingId.value = bindings[0]?.id ?? ''
  },
  { immediate: true }
)

const deployTargets = useAtomValue(() => deployTargetsAtom(props.workspaceId)(repoBindingId.value))

const view = computed(() => readView(deployTargets.value))

const read = computed(() => readValue(view.value))

const reload = () => void readInTurn(registry, deployTargetsAtom(props.workspaceId)(repoBindingId.value))

const draft = ref('')

const isTargetName = guard(DeployTargetName)

const added = computed(() => draft.value.trim())

const draftError = computed(() => {
  if (added.value === '') return undefined

  if (!isTargetName(added.value)) return 'Use letters, digits, dots, dashes, underscores and slashes.'

  return read.value?.order.includes(added.value) === true ? 'It is already listed.' : undefined
})

const { run, pending: saving, failure: listFailure } = useAtomAction(deployTargetsChangeAtom)

const naming = useAtomAction(deployTargetRunnersChangeAtom)

const pending = computed(() => saving.value || naming.pending.value)

const failure = computed(() => listFailure.value || naming.failure.value)

// A change saves the whole list, so it must start from the latest one.
const locked = computed(
  () => !props.canChange || pending.value || view.value.state !== 'ready' || view.value.refreshing
)

const waitReason = computed(() =>
  props.canChange ? 'Wait until the Deploy Targets are saved and read again' : 'Only a Workspace owner or admin changes this list'
)

const save = (targets: readonly string[]) => {
  naming.failure.value = ''

  return run({ workspaceId: props.workspaceId, repoBindingId: repoBindingId.value, targets })
}

const me = useSignedInPersonId(computed(() => props.workspaceId))

const runnersOfWorkspace = () => runnersAtom(props.canChange ? props.workspaceId : '')

const runnerList = useAtomValue(runnersOfWorkspace)

/** Another person's Runner may be named only when it is registered for deploys. */
const nameable = computed(() =>
  (readValue(readView(runnerList.value))?.items ?? []).filter(
    ({ status, role, ownership }) =>
      status === 'active' && (ownership.kind !== 'personal' || role === 'deploy' || ownership.ownerUserId === me.value)
  )
)

const runnerItems = ({ runners = [] }: DeployTargetState) =>
  nameable.value
    .filter(({ id }) => !runners.some(named => named.id === id))
    .map(({ id, name, role }) => ({ value: id, label: `${name} · ${runnerRoleWords(role)}` }))

function nameRunners(target: string, runners: readonly string[]) {
  listFailure.value = ''

  return naming.run({ workspaceId: props.workspaceId, repoBindingId: repoBindingId.value, target, runners })
}

const runnerIds = ({ runners = [] }: DeployTargetState) => runners.map(runner => runner.id)

const addRunner = (state: DeployTargetState, runnerId: string) => nameRunners(state.target, [...runnerIds(state), runnerId])

const removeRunner = (state: DeployTargetState, runnerId: string) =>
  nameRunners(
    state.target,
    runnerIds(state).filter(id => id !== runnerId)
  )

useRunScopeLive({
  workspaceId: computed(() => props.workspaceId),
  teamId: computed(() => undefined),
  changed: isRunnerReport,
  refresh: () => {
    reload()
    void readInTurn(registry, runnersOfWorkspace())
  }
})

const list = (target: string) => save([...(read.value?.order ?? []), target])

const unlist = (target: string) => save((read.value?.order ?? []).filter(listed => listed !== target))

async function add() {
  if (await list(added.value)) draft.value = ''
}

function move(target: string, by: -1 | 1) {
  const order = [...(read.value?.order ?? [])]
  const from = order.indexOf(target)
  order.splice(from + by, 0, ...order.splice(from, 1))

  return save(order)
}
</script>

<template>
  <section id="deploy-targets" class="kitman-settings-section" aria-labelledby="deploy-targets-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="deploy-targets-heading">Deploy Targets</h2>
        <p>
          Where a repository's Releases go, such as staging then production, in the order they reach them. A deploy to a
          target this list leaves out still works. A target that names Runners deploys only on their machines, once each
          machine accepts it itself.
        </p>
        <p v-if="!canChange">Only a Workspace owner or admin changes this list.</p>
      </div>
    </div>
    <p v-if="repoBindings.length === 0" class="text-sm text-muted">Bind a repository to list its Deploy Targets.</p>
    <template v-else>
      <UFormField v-if="repoBindings.length > 1" label="Repository" class="mb-4">
        <USelect
          v-model="repoBindingId"
          :items="repoBindings.map(binding => ({ label: `${binding.owner}/${binding.name}`, value: binding.id }))"
        />
      </UFormField>
      <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">Reading Deploy Targets…</p>
      <UAlert
        v-if="view.state === 'failed' || view.state === 'stale'"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="The Deploy Targets could not be read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
        role="alert"
      />
      <template v-if="read">
        <ul class="kitman-settings-list" aria-label="Deploy Targets">
          <li v-for="(state, index) in read.targets" :key="state.target" class="flex-wrap" :data-target="state.target">
            <div>
              <strong>{{ state.target }}</strong>
              <span v-if="state.running">
                Runs <span class="font-mono">{{ state.running.tag }}</span>
                <template v-if="state.running.revision">
                  at <span class="font-mono">{{ state.running.revision.slice(0, 12) }}</span>
                </template>
                since {{ formatKitmanDate(state.running.since) }}
              </span>
              <span v-else class="text-muted">Runs nothing Kitman knows</span>
              <span v-if="state.latest && state.latest.status !== 'deployed'" class="text-muted">
                Latest: {{ state.latest.tag }} {{ state.latest.status.replace('_', ' ') }}
              </span>
            </div>
            <section class="order-last grid w-full min-w-0 basis-full gap-2" :aria-label="`Who deploys to ${state.target}`">
              <h3 class="text-label text-(--kitman-ink-faint)">Runners</h3>
              <DeployTargetRunners :target="state">
                <template v-if="canChange" #actions="{ runner }">
                  <UButton
                    label="Remove"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                    :aria-label="`Remove ${runner.name} from ${state.target}`"
                    :disabled="locked"
                    :title="locked ? waitReason : undefined"
                    @click="removeRunner(state, runner.id)"
                  />
                </template>
              </DeployTargetRunners>
              <USelectMenu
                v-if="canChange"
                :model-value="undefined"
                :items="runnerItems(state)"
                value-key="value"
                size="sm"
                icon="i-lucide-server"
                class="w-full max-w-72"
                placeholder="Add a Runner"
                :search-input="{ placeholder: 'Find a Runner…' }"
                :aria-label="`Add a Runner to ${state.target}`"
                :disabled="locked"
                :title="locked ? waitReason : undefined"
                @update:model-value="addRunner(state, String($event))"
              >
                <template #empty>No other Runner of the Workspace can be named.</template>
              </USelectMenu>
            </section>
            <div v-if="state.listed" class="flex items-center gap-1">
              <UButton
                icon="i-lucide-arrow-up"
                size="xs"
                color="neutral"
                variant="ghost"
                :aria-label="`Move ${state.target} earlier`"
                :disabled="locked || index === 0"
                :title="index === 0 ? 'It is first already' : locked ? waitReason : undefined"
                @click="move(state.target, -1)"
              />
              <UButton
                icon="i-lucide-arrow-down"
                size="xs"
                color="neutral"
                variant="ghost"
                :aria-label="`Move ${state.target} later`"
                :disabled="locked || index === read.order.length - 1"
                :title="index === read.order.length - 1 ? 'It is last already' : locked ? waitReason : undefined"
                @click="move(state.target, 1)"
              />
              <UButton
                label="Unlist"
                size="xs"
                color="neutral"
                variant="ghost"
                :aria-label="`Unlist ${state.target}`"
                :disabled="locked"
                :title="locked ? waitReason : undefined"
                @click="unlist(state.target)"
              />
            </div>
            <UButton
              v-else
              label="List"
              size="xs"
              color="neutral"
              variant="ghost"
              :aria-label="`List ${state.target}`"
              :disabled="locked"
              :title="locked ? waitReason : undefined"
              @click="list(state.target)"
            />
          </li>
          <li v-if="read.targets.length === 0" class="text-sm text-muted">None yet.</li>
        </ul>
        <form v-if="canChange" class="mt-4 flex flex-wrap items-end gap-2" @submit.prevent="add">
          <UFormField label="Target" :error="draftError">
            <UInput v-model="draft" placeholder="staging" aria-label="Deploy Target to list" :maxlength="100" />
          </UFormField>
          <UButton type="submit" label="Add" variant="soft" :loading="pending" :disabled="locked || !added || draftError !== undefined" :title="locked ? waitReason : !added ? 'Name the Deploy Target first' : draftError" />
        </form>
      </template>
      <p v-if="!canChange" class="mt-3 text-sm text-muted">Only Workspace owners and admins choose a target's Runners.</p>
      <UAlert v-if="failure" class="mt-3" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
    </template>
  </section>
</template>
