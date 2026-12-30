<script setup lang="ts">
import type { PairingCode, PairingTarget } from '@kitman/core'
import { LiveEventTypes } from '@kitman/core/browser'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { harnessName, sandboxName } from '~~/shared/types/runner-access'
import { kitmanRequest } from '~/utils/browser-request'
import { isRunnerEligibilityChange } from '~/utils/run-timeline'
import { pairingWaitWords } from '~/utils/runners'

/** Without a target the code pairs the machine as you; with one, as that Runner alone. */
const props = defineProps<{ readonly target?: PairingTarget }>()

const emit = defineEmits<{
  'update:failed': [failed: boolean]
  /** Whether a machine reports its progress and is not ready yet. */
  'update:joining': [joining: boolean]
}>()

const config = useRuntimeConfig()

const workspaceId = useSelectedWorkspaceId()

const me = useSignedInPersonId(workspaceId)

const runners = useRunnerOperationsQuery(workspaceId)

const refetchInTurn = useRefetchInTurn()

const client = () => createKitmanClient(config.public.kitmanApiBaseUrl)

const pairing = ref<PairingCode | null>(null)

const minting = ref(false)

const feedback = ref('')

const failure = ref('')

watch(failure, message => emit('update:failed', message.length > 0))

const now = useNow({ interval: 1_000 })

const { view, refresh } = usePairingWait({
  pairing,
  runners: () => runners.data.value?.items ?? [],
  me: () => me.value,
  // A shared Runner takes its code's id.
  runnerId: () => (props.target === undefined ? undefined : props.target.kind === 'runner' ? props.target.runnerId : pairing.value?.id),
  now: () => now.value,
  refetchRunners: () => void refetchInTurn({ queryKey: runnerOperationsQueryKey(workspaceId.value) }),
  fetchStatus: pairingId =>
    kitmanRequest('getPairingCodeStatus', client().getPairingCodeStatus(workspaceId.value, pairingId))
})

const expiry = computed(() =>
  pairing.value === null
    ? ''
    : formatKitmanDate(pairing.value.expiresAt, 'time')
)

const choosesVms = computed(() => props.target?.kind !== 'runner')

const inVms = ref(false)

const command = computed(() => `${pairing.value?.command ?? ''}${choosesVms.value && inVms.value ? ' --vm' : ''}`)

watch(command, () => (feedback.value = ''))

const waiting = computed(() => (view.value?.state === 'waiting' ? view.value : undefined))

const waitWords = computed(() =>
  waiting.value === undefined ? undefined : pairingWaitWords(waiting.value, props.target !== undefined)
)

/** What stopped the machine, for as long as it has not run the command again. */
const problem = computed(() => {
  if (view.value?.state === 'expired') return view.value.problem

  return waiting.value?.progress?.step === 'failed' ? waiting.value.progress.problem : undefined
})

watch(
  () => waiting.value?.progress !== undefined,
  joining => emit('update:joining', joining)
)

const pairedRunner = computed(() => (view.value?.state === 'paired' ? view.value.runner : undefined))

// The code is spent once the machine answers, so the page stops holding it.
watch(pairedRunner, runner => {
  if (runner !== undefined && pairing.value !== null) pairing.value = { ...pairing.value, code: '', command: '' }
})

async function mint() {
  minting.value = true
  feedback.value = ''
  failure.value = ''

  try {
    pairing.value = await kitmanRequest(
      'mintPairingCode',
      client().mintPairingCode(workspaceId.value, props.target === undefined ? {} : { target: props.target })
    )
  } catch (error) {
    failure.value = error instanceof Error ? error.message : 'A Pairing Code could not be minted.'
  } finally {
    minting.value = false
  }
}

useRunScopeLive({
  workspaceId,
  teamId: computed(() => undefined),
  changed: isRunnerEligibilityChange,
  refresh
})

useScopeLive({
  workspaceId,
  scope: () =>
    me.value === undefined ? undefined : { kind: 'user', workspaceId: workspaceId.value, userId: me.value },
  changed: event => event.type === LiveEventTypes.PairingReported,
  refresh
})

async function copy() {
  if (pairing.value === null) return

  try {
    await navigator.clipboard.writeText(command.value)
    feedback.value = 'Command copied.'
  } catch {
    feedback.value = 'The command could not be copied. Select it and copy it yourself.'
  }
}

onMounted(mint)
</script>

<template>
  <div class="kitman-pairing">
    <div v-if="pairedRunner" class="kitman-pairing-paired" role="status">
      <UIcon name="i-lucide-circle-check" class="text-success" aria-hidden="true" />
      <div>
        <p class="font-semibold">{{ pairedRunner.name }} is {{ view?.state === 'paired' && view.progress ? 'ready: its first check passed' : 'paired and online' }}</p>
        <p class="text-sm text-muted">
          {{ pairedRunner.capabilities.harnesses.map(harnessName).join(', ') || 'No Harness signed in yet' }} · sandbox
          {{ pairedRunner.capabilities.sandboxBackends.map(sandboxName).join(', ') || 'none, runs on the host as you' }}
        </p>
      </div>
    </div>

    <template v-else-if="view?.state === 'expired'">
      <p class="text-sm" role="status">This code expired before a machine used it. Get a new one to pair.</p>
      <UAlert v-if="problem" color="error" variant="soft" icon="i-lucide-circle-alert" :title="problem.message" :description="problem.fix" />
      <UButton label="New code" icon="i-lucide-refresh-cw" :loading="minting" @click="mint" />
    </template>

    <template v-else-if="!(failure && pairing === null)">
      <p v-if="target === undefined" class="text-sm">
        Paste this into a terminal on the {{ inVms ? 'Linux' : 'Linux or macOS' }} machine that should run your Agents. It installs what is missing, signs
        the machine in as you and keeps its Runner running.
      </p>
      <p v-else class="text-sm">
        Paste this into a terminal on the machine that should run this Runner. It installs what is missing and gives the
        machine the Runner's own credential, signing in no person.
        <template v-if="!inVms">
          For a container or every replica of a cluster, run
          <code>kitman pair &lt;code&gt; --credential-file &lt;path&gt;</code> instead and mount that file.
        </template>
      </p>
      <UFormField v-if="pairing" label="Pairing command" :hint="`Expires ${expiry}; works once`">
        <div class="kitman-pairing-command">
          <UInput :model-value="command" readonly class="min-w-0 flex-1 font-mono" />
          <UButton icon="i-lucide-copy" label="Copy" color="neutral" variant="outline" @click="copy" />
        </div>
      </UFormField>
      <USwitch
        v-if="pairing && choosesVms"
        v-model="inVms"
        label="Run work in virtual machines (new)"
        description="Needs a Linux machine with KVM."
      />
      <UAlert
        v-if="problem"
        role="alert"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        :title="problem.message"
      >
        <template #description>
          <p>{{ problem.fix }}</p>
          <p class="mt-2 text-muted">This page moves on when the command runs again.</p>
        </template>
      </UAlert>
      <div v-else-if="waitWords" class="kitman-pairing-waiting" role="status">
        <UIcon name="i-lucide-loader-circle" class="animate-spin motion-reduce:animate-none" aria-hidden="true" />
        <div>
          <p class="font-semibold">{{ waitWords.title }}</p>
          <p class="text-sm text-muted">{{ waitWords.detail }}</p>
        </div>
      </div>
      <UButton v-if="pairing" label="New code" icon="i-lucide-refresh-cw" size="xs" variant="ghost" :loading="minting" @click="mint" />
    </template>

    <UAlert
      v-if="failure"
      role="alert"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="No Pairing Code yet"
      :description="failure"
      :actions="[{ label: 'Retry', color: 'error', variant: 'outline', loading: minting, onClick: mint }]"
    />

    <p class="text-sm text-muted" role="status">{{ feedback }}</p>
  </div>
</template>
