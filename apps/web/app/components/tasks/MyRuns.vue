<script setup lang="ts">
import type { RunListItem } from '@kitman/core'
import type { ReadView } from '~/utils/kitman-atoms'
import { runListRow } from '~/utils/run-list'

defineProps<{
  view: ReadView<unknown>
  runs: readonly RunListItem[]
  /** More of the person's Runs work than were read. */
  more: boolean
}>()

const emit = defineEmits<{ retry: [] }>()

const now = useNow({ interval: 30_000 })
</script>

<template>
  <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Runs">
    <USkeleton v-for="index in 3" :key="index" class="h-9" />
  </div>
  <UAlert
    v-else-if="view.state === 'failed'"
    color="error"
    variant="soft"
    icon="i-lucide-circle-alert"
    title="Your Runs could not be read"
    :description="view.message"
    :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: () => emit('retry') }]"
  />
  <div v-else class="space-y-4">
    <UAlert
      v-if="view.state === 'stale'"
      color="warning"
      variant="soft"
      icon="i-lucide-cloud-off"
      title="Showing your Runs as last read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: () => emit('retry') }]"
    />
    <UEmpty
      v-if="runs.length === 0"
      title="None of your Runs are working"
      description="Runs you start show here while they work."
      :actions="[{ label: 'New run', icon: 'i-lucide-play', variant: 'soft', to: '/loops' }]"
    >
      <template #leading><CommonKitman class="kitman-empty-dog dream-breath" asleep /></template>
    </UEmpty>
    <section v-else aria-labelledby="my-work-runs" class="space-y-2">
      <h2 id="my-work-runs" class="sr-only">Your Runs still working</h2>
      <RunsRunTable
        :rows="runs.map(item => runListRow(item, now))"
        labelledby="my-work-runs"
        :busy="view.state === 'ready' && view.refreshing"
      />
      <p v-if="more" class="text-sm text-muted">
        These are your latest {{ runs.length }} working Runs; more are working. See all of them on
        <NuxtLink to="/runs" class="underline">Runs</NuxtLink>.
      </p>
    </section>
  </div>
</template>
