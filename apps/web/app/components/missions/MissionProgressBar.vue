<script setup lang="ts">
import { meter, tasksDone } from '~/utils/missions'

const props = defineProps<{
  progress: { readonly completed: number; readonly total: number }
  /** What the progress is of, such as the Project's name. */
  label: string
  /** Shows the Task counts beside the percentage, not only in its accessible name. */
  withCounts?: boolean
}>()

const shown = computed(() => ({ ...meter(props.progress), counts: tasksDone(props.progress) }))
</script>

<template>
  <div class="kitman-project-progress" :title="shown.counts">
    <UProgress :model-value="shown.value" size="sm" class="flex-1" :aria-label="`${label}: ${shown.counts}`" />
    <span class="text-xs text-muted tabular-nums">
      {{ shown.label }}<template v-if="withCounts"> · {{ shown.counts }}</template>
    </span>
  </div>
</template>
