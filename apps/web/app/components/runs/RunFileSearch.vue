<script setup lang="ts">
import type { RunStatus } from '@kitman/core'
import {
  runFileTryWords,
  type RunFileSearchMatch,
  type RunFileSearchMode,
  type RunFileSearchResult
} from '@kitman/core/browser'
import { browserFetchJson } from '~/utils/browser-request'

const props = defineProps<{ readonly workspaceId: string }>()

const config = useRuntimeConfig()

const q = ref('')

const mode = ref<RunFileSearchMode>('text')

const caseSensitive = ref(false)

const task = ref('')

const runId = ref('')

const loop = ref('')

const check = ref('')

const status = ref('any')

const name = ref('')

const since = ref('')

const until = ref('')

const loading = ref(false)

const loadingMore = ref(false)

const searched = ref(false)

const error = ref('')

const matches = ref<RunFileSearchMatch[]>([])

const filesScanned = ref(0)

const hasMore = ref(false)

const nextCursor = ref<string>()

const stoppedEarly = ref(false)

const modes = [
  { value: 'text', label: 'Text' },
  { value: 'regex', label: 'Regex' }
] as const satisfies readonly { readonly value: RunFileSearchMode; readonly label: string }[]

/** Every Run status, so a new one fails the type check until it is offered. */
const runStatusLabels: Record<Exclude<RunStatus, 'failed'>, string> = {
  pending: 'Pending',
  running: 'Running',
  blocked: 'Blocked',
  completed: 'Completed',
  canceled: 'Canceled',
  expired: 'Expired'
}

// `failed` and `passed` match the check that kept a file, or a failed Run's other files.
const statusItems = [
  { value: 'any', label: 'Any status' },
  { value: 'failed', label: 'Failed' },
  { value: 'passed', label: 'Passed' },
  ...Object.entries(runStatusLabels).map(([value, label]) => ({ value, label }))
]

const toIsoInput = (value: string) => {
  const trimmed = value.trim()

  if (trimmed === '') return undefined
  const parsed = Date.parse(trimmed)

  return Number.isNaN(parsed) ? trimmed : new Date(parsed).toISOString()
}

const buildQuery = (cursor?: string) => {
  const params = new URLSearchParams({ q: q.value.trim(), mode: mode.value })
  const sinceIso = toIsoInput(since.value)
  const untilIso = toIsoInput(until.value)

  const optional: readonly (readonly [string, string | undefined])[] = [
    ['caseSensitive', caseSensitive.value ? 'true' : undefined],
    ['task', task.value.trim() || undefined],
    ['runId', runId.value.trim() || undefined],
    ['loop', loop.value.trim() || undefined],
    ['check', check.value.trim() || undefined],
    ['status', status.value === 'any' ? undefined : status.value],
    ['name', name.value.trim() || undefined],
    ['since', sinceIso],
    ['until', untilIso],
    ['cursor', cursor]
  ]

  for (const [key, value] of optional) if (value !== undefined) params.set(key, value)

  return params
}

async function runSearch(append = false) {
  const needle = q.value.trim()

  if (needle === '') {
    error.value = 'Enter text or a regular expression to search.'

    return
  }

  if (append && (!hasMore.value || nextCursor.value === undefined || loadingMore.value)) return

  if (!append && loading.value) return

  error.value = ''

  if (append) loadingMore.value = true
  else loading.value = true

  try {
    const params = buildQuery(append ? nextCursor.value : undefined)
    const url = `${config.public.kitmanApiBaseUrl}/v1/workspaces/${encodeURIComponent(props.workspaceId)}/run-files/search?${params}`
    const result = await browserFetchJson<RunFileSearchResult>('searchRunFiles', url, { credentials: 'include' })

    searched.value = true

    if (append) {
      matches.value = [...matches.value, ...result.matches]
      filesScanned.value += result.filesScanned
    } else {
      matches.value = [...result.matches]
      filesScanned.value = result.filesScanned
    }

    hasMore.value = result.hasMore
    nextCursor.value = result.nextCursor
    stoppedEarly.value = result.stoppedBy !== undefined
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : 'Run files could not be searched.'
  } finally {
    loading.value = false
    loadingMore.value = false
  }
}

function resetFilters() {
  task.value = ''
  runId.value = ''
  loop.value = ''
  check.value = ''
  status.value = 'any'
  name.value = ''
  since.value = ''
  until.value = ''
}

const hasFilters = computed(
  () =>
    task.value.trim() !== '' ||
    runId.value.trim() !== '' ||
    loop.value.trim() !== '' ||
    check.value.trim() !== '' ||
    status.value !== 'any' ||
    name.value.trim() !== '' ||
    since.value.trim() !== '' ||
    until.value.trim() !== ''
)
</script>

<template>
  <section class="space-y-4" aria-label="Search Run files">
    <form class="space-y-3" @submit.prevent="runSearch(false)">
      <div class="flex flex-wrap items-center gap-2">
        <label class="sr-only" for="run-file-search-query">Search query</label>
        <UInput
          id="run-file-search-query"
          v-model="q"
          icon="i-lucide-search"
          placeholder="Search check logs and Run files"
          class="min-w-60 flex-1"
        />
        <CommonFilterChips v-model="mode" label="Mode" :items="modes" />
        <UButton
          type="button"
          size="sm"
          color="neutral"
          :variant="caseSensitive ? 'soft' : 'outline'"
          :aria-pressed="caseSensitive"
          label="Aa"
          aria-label="Case sensitive"
          @click="caseSensitive = !caseSensitive"
        />
        <UButton type="submit" icon="i-lucide-search" label="Search" :loading="loading" />
      </div>

      <div class="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <UFormField label="Task" name="task">
          <UInput v-model="task" placeholder="e.g. KIT-1004" class="w-full" />
        </UFormField>
        <UFormField label="Run" name="runId">
          <UInput v-model="runId" placeholder="Run ID" class="w-full" />
        </UFormField>
        <UFormField label="Loop" name="loop">
          <UInput v-model="loop" placeholder="e.g. software-engineering:build" class="w-full" />
        </UFormField>
        <UFormField label="Check" name="check">
          <UInput v-model="check" placeholder="e.g. platform:quality" class="w-full" />
        </UFormField>
        <UFormField label="Status" name="status">
          <USelect v-model="status" :items="statusItems" value-key="value" label-key="label" class="w-full" />
        </UFormField>
        <UFormField label="File name" name="name">
          <UInput v-model="name" placeholder="e.g. platform-quality.log" class="w-full" />
        </UFormField>
        <UFormField label="Since" name="since">
          <UInput v-model="since" type="datetime-local" class="w-full" />
        </UFormField>
        <UFormField label="Until" name="until">
          <UInput v-model="until" type="datetime-local" class="w-full" />
        </UFormField>
      </div>

      <div v-if="hasFilters" class="flex justify-end">
        <UButton type="button" size="xs" color="neutral" variant="ghost" label="Clear filters" @click="resetFilters" />
      </div>
    </form>

    <UAlert v-if="error" color="error" variant="soft" icon="i-lucide-circle-alert" :title="error" role="alert" />

    <div v-if="loading" class="space-y-2" aria-busy="true" aria-label="Searching Run files">
      <USkeleton v-for="slot in 4" :key="slot" class="h-16" />
    </div>

    <template v-else-if="searched">
      <p class="text-sm text-muted" role="status">
        {{ matches.length }} match{{ matches.length === 1 ? '' : 'es' }} across {{ filesScanned }} file{{ filesScanned === 1 ? '' : 's' }}.
      </p>

      <div v-if="matches.length === 0" class="rounded-lg border border-default p-6 text-center text-sm text-muted">
        No matching lines found.
      </div>

      <ul v-else class="divide-y divide-default rounded-lg border border-default">
        <li v-for="(hit, idx) in matches" :key="`${hit.file.id}:${hit.lineNumber}:${idx}`" class="space-y-1 p-3">
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <NuxtLink :to="hit.link" class="font-medium text-link hover:underline">
              {{ hit.file.name }}:{{ hit.lineNumber }}
            </NuxtLink>
            <span v-for="words in runFileTryWords(hit.file)" :key="words" class="text-muted">{{ words }}</span>
            <UBadge v-if="hit.run.taskKey" color="neutral" variant="subtle" size="sm">{{ hit.run.taskKey }}</UBadge>
            <UBadge
              v-if="hit.check"
              :color="hit.check.status === 'passed' ? 'success' : 'error'"
              variant="subtle"
              size="sm"
            >
              {{ hit.check.name }} ({{ hit.check.status }})
            </UBadge>
            <span class="text-muted">{{ hit.run.loopId }}</span>
            <span class="text-muted">·</span>
            <span class="text-muted"><CommonTimestamp :at="hit.file.createdAt" /></span>
          </div>
          <pre class="overflow-x-auto rounded bg-elevated/60 px-2.5 py-1.5 font-mono text-xs"><code>{{ hit.line }}</code></pre>
        </li>
      </ul>

      <p v-if="stoppedEarly && hasMore" class="text-sm text-muted" role="status">
        This search stopped after reading as much as one request may. Load more to search the rest.
      </p>

      <div v-if="hasMore && nextCursor" class="flex justify-center">
        <UButton
          type="button"
          color="neutral"
          variant="outline"
          label="Load more matches"
          :loading="loadingMore"
          @click="runSearch(true)"
        />
      </div>
    </template>
  </section>
</template>
