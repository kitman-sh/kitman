<script setup lang="ts">
import type { DetectedHarnessId, Runner } from '@kitman/core'
import { DetectedHarnessIds } from '@kitman/core/browser'

const props = defineProps<{ readonly runner: Runner; readonly canChoose: boolean }>()

const { setDefaultHarness } = useRunnerOperationsMutations({
  workspaceId: useSelectedWorkspaceId()
})

const harnessNames = { pi: 'Pi', claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' } satisfies Record<DetectedHarnessId, string>

const nameOf = (harness: string) => {
  const known = DetectedHarnessIds.find(id => id === harness)

  return known === undefined ? harness : harnessNames[known]
}

const offered = computed(() =>
  DetectedHarnessIds.filter(harness => props.runner.capabilities.harnesses.includes(harness)).map(harness => ({
    label: harnessNames[harness],
    value: harness
  }))
)

const current = computed(() => DetectedHarnessIds.find(harness => harness === props.runner.capabilities.defaultHarness))

const lacking = computed(() =>
  (props.runner.capabilities.harnessUnavailable ?? []).map(
    entry => `${nameOf(entry.harness)}: ${entry.missing.join(', ')}`
  )
)

async function choose(harness: DetectedHarnessId) {
  await setDefaultHarness.mutateAsync({ runnerId: props.runner.id, harness })
}
</script>

<template>
  <div class="mt-3 space-y-1 text-sm">
    <div v-if="canChoose && offered.length > 0" class="flex items-center gap-2">
      <span class="text-muted">Default Harness</span>
      <USelect
        :model-value="current"
        :items="offered"
        :loading="setDefaultHarness.isPending.value"
        :ui="{ content: 'min-w-fit' }"
        class="min-w-36"
        aria-label="Default Harness"
        size="sm"
        @update:model-value="choose"
      />
    </div>
    <p v-else class="text-muted">
      Default Harness <strong>{{ runner.capabilities.defaultHarness === undefined ? 'None' : nameOf(runner.capabilities.defaultHarness) }}</strong>
    </p>
    <p v-for="line in lacking" :key="line" class="text-muted">{{ line }}</p>
    <p v-if="setDefaultHarness.error.value" role="alert" class="text-error">
      The default Harness could not be changed: {{ setDefaultHarness.error.value.message }}
    </p>
  </div>
</template>
