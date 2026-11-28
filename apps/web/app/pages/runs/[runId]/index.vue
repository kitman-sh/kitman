<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'
import type { Run } from '@kitman/core'
import { BrowserRequestError, browserFetchJson } from '~/utils/browser-request'

const route = useRoute()

const config = useRuntimeConfig()

const runId = computed(() => RuntimeType.isString(route.params.runId) ? route.params.runId : '')

const runQuery = useQuery<Run>({
  queryKey: computed(() => ['kitman', 'run', runId.value]),
  enabled: useHydratedQueryEnabled(() => runId.value.length > 0),
  queryFn: ({ signal }) => browserFetchJson<Run>(
    'getRun',
    `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(runId.value)}`,
    { credentials: 'include', signal }
  )
})

const run = computed(() => runQuery.data.value)

const runError = computed(() => {
  const error = runQuery.error.value

  if (error instanceof BrowserRequestError && error.kind === 'forbidden') {
    return { title: 'Run access denied', description: 'Ask a workspace owner or admin for access to this Run.' }
  }

  if (error instanceof BrowserRequestError && error.kind === 'not_found') {
    return { title: 'Run unavailable', description: 'This Run does not exist or its details are protected.' }
  }

  return { title: 'Run details are unavailable', description: 'Check your connection, then retry.' }
})

useSeoMeta({ title: computed(() => run.value ? `Run ${run.value.id}` : 'Run') })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <h1 v-if="!run" class="sr-only">Run</h1>
        <div v-if="runQuery.isPending.value" class="space-y-3" aria-busy="true" aria-label="Loading Run">
          <USkeleton class="h-32" />
          <USkeleton class="h-48" />
        </div>
        <UAlert
          v-else-if="runQuery.isError.value"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          :title="runError.title"
          :description="runError.description"
        >
          <template #actions><UButton label="Retry" color="error" variant="outline" @click="runQuery.refetch()" /></template>
        </UAlert>
        <RunsProgramRunView v-else-if="run" :run-id="run.id" />
      </main>
    </template>
  </UDashboardPanel>
</template>
