<script setup lang="ts">
import type { Runner, RunnerSettings } from '@kitman/core'
import { shownRunnerSetting } from '@kitman/core/browser'
import { harnessLabel } from '~/utils/model-routing'
import { sandboxName } from '~~/shared/types/runner-access'
import {
  runnerAppliesPriority,
  runnerPriorityNotes,
  runnerSandboxChoices,
  runnerSettingChangeSentence,
  runnerSettingLabels,
  runnerSettingsForm,
  runnerSettingsFormRefusals,
  runnerSettingsNotApplied,
  runnerSettingsSavedStatus,
  runnerSettingsUpdate,
  sameAsAgents,
  shownConcurrency
} from '~~/shared/types/runner-settings'

const props = defineProps<{
  readonly runner: Runner
  readonly settings: RunnerSettings
  readonly canManage: boolean
  readonly me: string | undefined
}>()

const { updateSettings } = useRunnerOperationsMutations({ workspaceId: useSelectedWorkspaceId() })

const history = useRunnerSettingsHistoryQuery(computed(() => props.runner.id))

const form = reactive(runnerSettingsForm(props.settings))

watch(
  () => props.settings,
  current => Object.assign(form, runnerSettingsForm(current))
)

const personal = computed(() => props.runner.ownership.kind === 'personal')

const pools = [
  {
    setting: 'ioConcurrency' as const,
    description:
      'Work Units that mostly wait, such as agents and orchestration, each Runner process runs at once. auto runs 12.'
  },
  {
    setting: 'computeConcurrency' as const,
    description:
      "Work Units that keep the CPU busy, such as Verifications and commands, each Runner process runs at once. auto fits its machine's cores and memory."
  }
]

const shownPool = (setting: (typeof pools)[number]['setting']) =>
  shownConcurrency(props.settings[setting], props.runner.appliedSettings?.[setting])

const priorityItems = [
  { label: 'normal', value: 'normal' as const },
  { label: 'background, only on CPU nothing else wants', value: 'background' as const }
]

const sandboxItems = computed(() =>
  runnerSandboxChoices({
    personal: personal.value,
    unavailable: props.runner.capabilities.sandboxUnavailable ?? []
  })
)

const checkSandboxItems = computed(() => [{ label: 'Same as agents', value: sameAsAgents }, ...sandboxItems.value])

const wrappedDescription = { itemDescription: 'whitespace-normal' }

const runnerHarnesses = computed(() =>
  [
    ...new Set([
      ...(props.runner.capabilities?.harnesses ?? []),
      ...(props.settings.disabledHarnesses ?? []),
      ...form.disabledHarnesses
    ])
  ].toSorted()
)

const isHarnessEnabled = (harness: string) => !form.disabledHarnesses.includes(harness)

const setHarnessEnabled = (harness: string, enabled: boolean) => {
  form.disabledHarnesses = enabled
    ? form.disabledHarnesses.filter(item => item !== harness)
    : form.disabledHarnesses.includes(harness)
      ? form.disabledHarnesses
      : [...form.disabledHarnesses, harness]
}

const refusals = computed(() => runnerSettingsFormRefusals(form))

const changes = computed(() => runnerSettingsUpdate(props.settings, form))

const unsaved = computed(() =>
  Object.keys(refusals.value).length > 0
    ? 'Correct the numbers first'
    : Object.keys(changes.value).length === 0
      ? 'Change a setting first'
      : undefined
)

const notApplied = computed(() =>
  runnerSettingsNotApplied(props.settings, props.runner.appliedSettings, {
    shared: !personal.value,
    problems: props.runner.state.kind === 'needs_attention' ? props.runner.state.problems : []
  })
)

const priorityNotes = computed(() => runnerPriorityNotes(props.settings, props.runner.appliedSettings))

const status = ref('')

watch(
  () => props.runner.id,
  () => {
    status.value = ''
    updateSettings.reset()
  }
)

async function save() {
  status.value = ''
  const runnerId = props.runner.id
  const saved = { ...props.settings, ...changes.value }

  try {
    await updateSettings.mutateAsync({ runnerId: props.runner.id, settings: changes.value })
  } catch {
    // updateSettings.error shows why.
    return
  }

  if (props.runner.id === runnerId) status.value = runnerSettingsSavedStatus(
      saved,
      runnerAppliesPriority(props.runner.appliedSettings)
    )
}
</script>

<template>
  <section aria-labelledby="runner-settings-heading" class="space-y-4">
    <div>
      <h3 id="runner-settings-heading" class="text-base font-semibold text-highlighted">Settings</h3>
      <p class="mt-1 text-sm text-muted">
        Kitman keeps these, and the Runner reads them as it runs. Running agents on the host also takes the machine's own
        consent, <code>KITMAN_RUNNER_ALLOW_FULL_ACCESS=1</code>, which Kitman cannot give.
      </p>
    </div>

    <form v-if="canManage" class="grid gap-3 sm:grid-cols-2" @submit.prevent="save">
      <UFormField
        v-for="{ setting, description } in pools"
        :key="setting"
        :label="runnerSettingLabels[setting]"
        :description="description"
        :error="refusals[setting]"
        :help="settings[setting] === 'auto' ? shownPool(setting) : undefined"
      >
        <UInput v-model="form[setting]" :aria-label="runnerSettingLabels[setting]" class="w-full" placeholder="auto" />
      </UFormField>
      <UFormField
        label="Priority"
        description="How readily its work gives way to the rest of its machine. background runs it only on CPU nothing else on the machine wants, and still on every core while the machine is idle."
      >
        <USelect v-model="form.priority" :items="priorityItems" aria-label="Priority" class="w-full" />
      </UFormField>
      <UFormField label="Sandbox" description="Where its agents run, and its checks unless they have their own.">
        <USelect
          v-model="form.sandbox"
          :items="sandboxItems"
          :ui="wrappedDescription"
          aria-label="Sandbox"
          class="w-full"
        />
      </UFormField>
      <UFormField :label="runnerSettingLabels.checkSandbox" description="Where its checks run.">
        <USelect
          v-model="form.checkSandbox"
          :items="checkSandboxItems"
          :ui="wrappedDescription"
          :aria-label="runnerSettingLabels.checkSandbox"
          class="w-full"
        />
      </UFormField>
      <UFormField label="Docker image" description="Pinned by digest, name@sha256:…; applies when it restarts.">
        <UInput v-model="form.dockerImage" aria-label="Docker image" class="w-full" placeholder="None" />
      </UFormField>
      <UFormField label="Check hosts" description="Hosts a sandboxed check may also reach, comma-separated.">
        <UInput v-model="form.checkHosts" aria-label="Check hosts" class="w-full" placeholder="None" />
      </UFormField>
      <UFormField label="Checks' Docker image" description="The docker:*-dind-rootless image a pipeline check runs. Does nothing for checks in a VM.">
        <UInput v-model="form.checkDockerImage" aria-label="Checks' Docker image" class="w-full" placeholder="None" />
      </UFormField>
      <UFormField label="Checks' registry image" description="The registry:3 image a pipeline check pulls through. Does nothing for checks in a VM.">
        <UInput v-model="form.checkRegistryImage" aria-label="Checks' registry image" class="w-full" placeholder="None" />
      </UFormField>
      <UFormField
        label="Failed workspace retention (hours)"
        description="Hours to keep a failed Run's workspace for debugging before deleting it; 0 deletes it immediately."
        :error="refusals.failedWorkspaceRetentionHours"
      >
        <UInput
          v-model="form.failedWorkspaceRetentionHours"
          inputmode="numeric"
          aria-label="Failed workspace retention (hours)"
          class="w-full"
        />
      </UFormField>
      <div v-if="runnerHarnesses.length > 0" class="space-y-2 sm:col-span-2">
        <div>
          <p class="text-sm font-medium text-highlighted">Enabled harnesses</p>
          <p class="text-xs text-muted">
            Turn off a detected harness on this Runner to opt it out of claiming steps for that harness.
          </p>
        </div>
        <div class="flex flex-wrap gap-4">
          <USwitch
            v-for="harness in runnerHarnesses"
            :key="harness"
            :model-value="isHarnessEnabled(harness)"
            :label="harnessLabel(harness)"
            :aria-label="`Enable ${harnessLabel(harness)} on this Runner`"
            @update:model-value="enabled => setHarnessEnabled(harness, enabled)"
          />
        </div>
      </div>
      <div class="sm:col-span-2">
        <UButton
          type="submit"
          label="Save settings"
          color="neutral"
          variant="outline"
          :loading="updateSettings.isPending.value"
          :disabled="unsaved !== undefined"
          :title="unsaved"
        />
      </div>
    </form>
    <dl v-else class="runner-facts">
      <div v-for="{ setting } in pools" :key="setting">
        <dt>{{ runnerSettingLabels[setting] }}</dt>
        <dd>{{ shownPool(setting) }}</dd>
      </div>
      <div>
        <dt>Priority</dt>
        <dd>{{ settings.priority }}</dd>
      </div>
      <div>
        <dt>Sandbox</dt>
        <dd>{{ sandboxName(settings.sandbox) }}</dd>
      </div>
      <div>
        <dt>{{ runnerSettingLabels.checkSandbox }}</dt>
        <dd>{{ settings.checkSandbox === null ? 'Same as agents' : sandboxName(settings.checkSandbox) }}</dd>
      </div>
      <div>
        <dt>Docker image</dt>
        <dd>{{ shownRunnerSetting(settings.dockerImage) }}</dd>
      </div>
      <div>
        <dt>Check hosts</dt>
        <dd>{{ shownRunnerSetting(settings.checkHosts) }}</dd>
      </div>
      <div>
        <dt>Checks' Docker image</dt>
        <dd>{{ shownRunnerSetting(settings.checkDockerImage) }}</dd>
      </div>
      <div>
        <dt>Checks' registry image</dt>
        <dd>{{ shownRunnerSetting(settings.checkRegistryImage) }}</dd>
      </div>
      <div>
        <dt>Failed workspace retention (hours)</dt>
        <dd>{{ settings.failedWorkspaceRetentionHours }}</dd>
      </div>
      <div v-if="(settings.disabledHarnesses ?? []).length > 0">
        <dt>Disabled harnesses</dt>
        <dd>{{ (settings.disabledHarnesses ?? []).map(harnessLabel).join(', ') }}</dd>
      </div>
    </dl>

    <p v-if="updateSettings.error.value" role="alert" class="text-sm text-error">
      The settings could not be saved: {{ updateSettings.error.value.message }}
    </p>
    <RunnerSavedStatus v-else-if="status" :text="status" />

    <div v-if="notApplied.length > 0" class="space-y-1 text-sm">
      <p class="text-muted">What it applies now:</p>
      <p v-for="line in notApplied" :key="line" class="text-warning">{{ line }}</p>
    </div>

    <div v-if="priorityNotes.length > 0" class="space-y-1 text-sm">
      <p v-for="line in priorityNotes" :key="line" class="text-muted">{{ line }}</p>
    </div>

    <details v-if="(history.data.value?.items.length ?? 0) > 0" class="text-sm">
      <summary class="cursor-pointer text-muted">History</summary>
      <ul class="mt-2 space-y-1">
        <li v-for="change in history.data.value?.items ?? []" :key="change.id">
          <CommonTimestamp :at="change.changedAt" class="text-muted" />
          {{ runnerSettingChangeSentence(change, me) }}
        </li>
      </ul>
    </details>
  </section>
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
