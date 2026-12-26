<script setup lang="ts">
import type { DeployTargetRunner, DeployTargetState } from '@kitman/core'
import type { VNode } from 'vue'
import CopyCommand from '~/components/common/CopyCommand.vue'
import { acceptCommandOf, runnerConsent, runnerRoleWords, type RunnerConsent } from '~/utils/deploy-targets'

/** The Runners a Deploy Target names, each with whether its machine accepts the target's deploys, or the command that has it. */
const props = defineProps<{ readonly target: Pick<DeployTargetState, 'target' | 'runners' | 'consent'> }>()

defineSlots<{ actions?: (slot: { runner: DeployTargetRunner }) => VNode[] }>()

const command = computed(() => acceptCommandOf(props.target))

const words = (consent: RunnerConsent) => {
  if (consent.state === 'out_of_reach')
    return 'It is removed or no longer serves this repository, so it gets no deploys.'

  if (consent.state === 'accepted') return 'Accepted by the machine'

  return consent.state === 'partly_accepted'
    ? `Accepted by the machine, but not with ${consent.missing.join(', ')}`
    : 'Not accepted by the machine yet, so it refuses these deploys'
}

const named = computed(() =>
  (props.target.runners ?? []).map(runner => ({ runner, consent: runnerConsent(runner, props.target.consent) }))
)

const asksForConsent = ({ state }: RunnerConsent) => state === 'not_accepted' || state === 'partly_accepted'
</script>

<template>
  <p v-if="named.length === 0" class="text-sm text-muted" data-no-runners>
    None. It deploys from the personal Runner of whoever starts it.
  </p>
  <ul v-else class="grid gap-3" :aria-label="`Runners of ${target.target}`">
    <li v-for="{ runner, consent } in named" :key="runner.id" class="grid min-w-0 gap-1.5 text-sm" :data-runner="runner.id">
      <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span class="font-medium text-highlighted [overflow-wrap:anywhere]">{{ runner.name }}</span>
        <UBadge v-if="consent.state !== 'out_of_reach'" :label="runnerRoleWords(runner.role)" color="neutral" variant="subtle" size="sm" />
        <slot name="actions" :runner="runner" />
      </div>
      <p class="flex items-start gap-1.5" :class="consent.state === 'accepted' ? 'text-success' : 'text-warning'" :data-consent="consent.state">
        <UIcon :name="consent.state === 'accepted' ? 'i-lucide-circle-check' : 'i-lucide-circle-alert'" class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        {{ words(consent) }}
      </p>
      <p v-if="runner.accepts?.length" class="text-xs text-muted" data-accepts>
        It may set <span class="font-mono [overflow-wrap:anywhere]">{{ runner.accepts.join(', ') }}</span>
      </p>
      <template v-if="asksForConsent(consent)">
        <template v-if="command">
          <p class="text-xs text-muted">
            Run this on the machine, as the user its Runner runs as.
            <template v-if="target.consent?.variables.length">
              Kitman chooses the values of the names after <code>--allow</code>, so accept none that can change which code
              the deploy runs.
            </template>
          </p>
          <CopyCommand :command="command" :label="`Copy the command for ${runner.name}`" />
        </template>
        <p v-else class="text-xs text-muted">
          No machine can accept it: the repository or the target has a name that Kitman puts in no command.
        </p>
      </template>
    </li>
  </ul>
</template>
