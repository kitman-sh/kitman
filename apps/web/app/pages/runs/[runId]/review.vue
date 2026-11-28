<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'

const route = useRoute()

const runId = computed(() => RuntimeType.isString(route.params.runId) ? route.params.runId : '')

useSeoMeta({ title: 'Review' })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <RunsRunReviewView v-if="runId" :run-id="runId" />
      </main>
    </template>
  </UDashboardPanel>
</template>
