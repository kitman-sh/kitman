<script setup lang="ts">
import type { RunDisplayState } from '@kitman/core'
import { stepsSummary } from '~/utils/run-list'
import { runStatus } from '~/utils/run-status'

const props = defineProps<{ readonly steps: readonly RunDisplayState[]; readonly graph: readonly RunDisplayState[] }>()

const summary = computed(() => stepsSummary(props.steps))
</script>

<template>
  <span v-if="steps.length === 0" class="kitman-runs-steps kitman-runs-num">{{ summary.text }}</span>
  <UTooltip
    v-else
    :content="{ side: 'top', align: 'start' }"
    :ui="{ content: 'h-auto max-w-[min(20rem,calc(100vw-2rem))] items-start py-1.5' }"
  >
    <span class="kitman-runs-steps" role="img" tabindex="0" :aria-label="summary.label">{{ summary.text }}</span>
    <template #content>
      <span class="kitman-runs-steps-detail">
        <RunsRunMiniGraph :states="graph" />
        <span class="kitman-runs-steps-counts">
          <span v-for="count in summary.counts" :key="count.state" class="kitman-runs-steps-count">
            <span :class="['kitman-run-mini-glyph', `kitman-status-${runStatus(count.state).role}`]">
              <RunsRunStatusGlyph :glyph="runStatus(count.state).glyph" />
            </span>
            {{ count.count }} {{ count.label.toLowerCase() }}
          </span>
        </span>
      </span>
    </template>
  </UTooltip>
</template>
