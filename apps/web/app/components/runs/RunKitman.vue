<script setup lang="ts">
import type { TrickLoop } from '@kitman/brand/components/TrickScene.vue'
import type { RunDisplayState } from '@kitman/core'

/** Kitman beside a Run's facts: doing the Loop's trick while it works, and holding the ball while it needs you. */
const { state, loopId } = defineProps<{ readonly state: RunDisplayState; readonly loopId: string }>()

const tricks = new Map<string, TrickLoop>([
  ['research', 'Research'],
  ['firewatch', 'Firewatch'],
  ['tidy', 'Tidy'],
  ['hillclimb', 'Hillclimb'],
  ['sweep', 'Sweep'],
  ['revert', 'Revert'],
  ['review', 'Review'],
  ['hindsight', 'Hindsight']
])

const trick = computed(() => tricks.get(loopId))
</script>

<template>
  <CommonKitman v-if="state === 'needs_you'" class="kitman-run-dog wag-slow blink" holds />
  <div v-else-if="state === 'running'" class="kitman-run-trick" aria-hidden="true">
    <TrickScene v-if="trick" :loop="trick" field="mint" />
    <KitmanDog v-else class="wag blink" ground="var(--mint)" tip="var(--white)" />
  </div>
</template>
