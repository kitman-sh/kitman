<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { AgentFeedbackBugs } from '@kitman/core'
import * as Exit from 'effect/Exit'
import { type StampedAgentFeedback, agentFeedbackAtom, setAgentFeedbackAtom } from '~/utils/agent-feedback'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'

const props = defineProps<{ workspaceId: string; canChange: boolean }>()

const setting = useAtomValue(() => agentFeedbackAtom(props.workspaceId))

const view = computed(() => readView(setting.value))

/** The last save's committed setting, shown until a read that started after it lands. */
const committed = shallowRef<StampedAgentFeedback & { readonly workspaceId: string }>()

const current = computed(() => {
  const read = readValue(view.value)
  const saved = committed.value

  if (saved?.workspaceId !== props.workspaceId) return read?.setting

  return read !== undefined && read.at > saved.at ? read.setting : saved.setting
})

/** A save still waiting, in whichever Workspace it was made; one save at a time. */
const saving = ref(false)

const registry = injectRegistry()

const reload = () => registry.refresh(agentFeedbackAtom(props.workspaceId))

const set = useAtomSet(() => setAgentFeedbackAtom, { mode: 'promiseExit' })

const save = async (agentFeedbackBugs: AgentFeedbackBugs) => {
  if (saving.value) throw new Error('Another change to this setting is still saving.')

  const workspaceId = props.workspaceId
  saving.value = true

  try {
    const exit = await set({ workspaceId, setting: { agentFeedbackBugs } })

    if (Exit.isFailure(exit)) throw new Error(failureMessage(exit.cause))
    committed.value = { workspaceId, ...exit.value }
    registry.refresh(agentFeedbackAtom(workspaceId))
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section id="kitman-feedback" class="kitman-settings-section" aria-labelledby="kitman-feedback-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="kitman-feedback-heading">Kitman Feedback</h2>
        <p>Whether this Workspace's agents tell Kitman about bugs that are Kitman's own.</p>
      </div>
    </div>
    <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">Reading the Kitman Feedback setting…</p>
    <UAlert
      v-else-if="view.state === 'failed' || view.state === 'stale'"
      :color="view.state === 'failed' ? 'error' : 'warning'"
      variant="soft"
      icon="i-lucide-circle-alert"
      :title="
        view.state === 'failed'
          ? 'The Kitman Feedback setting could not be read'
          : 'The Kitman Feedback setting could not be read again'
      "
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <SettingsAgentFeedbackSwitch v-if="current !== undefined" :setting="current" :can-change="canChange" :busy="saving" :save="save" />
  </section>
</template>
