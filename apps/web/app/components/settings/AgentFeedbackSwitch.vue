<script setup lang="ts">
import type { AgentFeedbackBugs, WorkspaceAgentFeedback } from '@kitman/core'

const props = defineProps<{
  setting: WorkspaceAgentFeedback
  canChange: boolean
  busy?: boolean
  save: (agentFeedbackBugs: AgentFeedbackBugs) => Promise<void>
}>()

const saving = ref<AgentFeedbackBugs>()

const failure = ref('')

const on = computed(() => (saving.value ?? props.setting.agentFeedbackBugs) === 'on')

const defaultText = computed(() =>
  props.setting.hosting === 'cloud'
    ? "On by default, because this Workspace runs on Kitman's cloud."
    : 'Off by default, because this Workspace runs on a self-hosted Kitman.'
)

async function turn(value: boolean) {
  saving.value = value ? 'on' : 'off'
  failure.value = ''

  try {
    await props.save(saving.value)
  } catch (error) {
    failure.value = error instanceof Error ? error.message : 'That did not save.'
  } finally {
    saving.value = undefined
  }
}
</script>

<template>
  <dl class="kitman-settings-rows kitman-settings-rows-detail">
    <div>
      <dt>
        <strong>Agents send Kitman Feedback bugs</strong>
        <span>{{ defaultText }}{{ setting.stored === null ? ' Not changed here yet.' : '' }}</span>
        <span>
          An agent's bug carries only the redacted Run evidence that shows Kitman failed: Kitman's version, the error
          class, the Step and Harness kinds, and the Run ids. It carries no text, code or other content, and agents never
          send ideas.
        </span>
      </dt>
      <dd>
        <USwitch
          :model-value="on"
          aria-label="Agents send Kitman Feedback bugs"
          :disabled="!canChange || busy || saving !== undefined"
          :title="canChange ? undefined : 'Only an owner or admin can change this.'"
          :loading="busy || saving !== undefined"
          @update:model-value="turn"
        />
      </dd>
    </div>
  </dl>
  <UAlert v-if="failure" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
</template>
