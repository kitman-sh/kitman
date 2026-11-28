<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  isRunListChange,
  runFilterOf,
  runFilterQuery,
  runFilters,
  runListAtom,
  runListPagesAtom,
  runListRow,
  runLoopOf,
  type RunFilter
} from '~/utils/run-list'

const props = defineProps<{ readonly workspaceId: string }>()

const route = useRoute()

const newWork = useNewWork()

const router = useRouter()

const filter = computed({
  get: () => runFilterOf(route.query),
  set: (next: RunFilter) => router.replace({ query: { ...route.query, ...runFilterQuery(next) } })
})

const loop = computed(() => runLoopOf(route.query))

const showEveryLoop = () => router.replace({ query: { ...route.query, loop: undefined } })

const showAll = () => router.replace({ query: { ...route.query, ...runFilterQuery('all'), loop: undefined } })

const atom = () => runListAtom(props.workspaceId)(filter.value)(loop.value)

const list = useAtomValue(atom)

const view = computed(() => readView(list.value))

const pages = useLaterPages(
  () => runListPagesAtom(props.workspaceId)(filter.value)(loop.value),
  () => view.value
)

const now = useNow({ interval: 30_000 })

const rows = computed(() => (readValue(view.value)?.items ?? []).map(item => runListRow(item, now.value)))

const registry = injectRegistry()

const refresh = () => registry.refresh(atom())

useRunScopeLive({
  workspaceId: computed(() => props.workspaceId),
  teamId: computed(() => undefined),
  changed: isRunListChange,
  refresh
})

const table = useTemplateRef<HTMLElement>('table')

const firstNewRow = ref<number>()

const loadMore = () => {
  firstNewRow.value = rows.value.length
  pages.loadMore()
}

watch(
  () => rows.value.length,
  length => {
    const index = firstNewRow.value

    if (index === undefined || length <= index) return
    firstNewRow.value = undefined
    table.value?.querySelectorAll<HTMLElement>('[data-run-link]')[index]?.focus()
  },
  { flush: 'post' }
)
</script>

<template>
  <div class="space-y-4">
    <CommonFilterChips
      v-model="filter"
      label="Filter Runs"
      :items="runFilters.map(item => ({ value: item.id, label: item.label }))"
    />

    <p v-if="loop" class="kitman-runs-loop-scope">
      <span>Runs of the <strong>{{ rows[0]?.loop ?? loop }}</strong> Loop</span>
      <UButton label="Show every Loop" color="neutral" variant="link" size="sm" @click="showEveryLoop" />
    </p>

    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Runs">
      <USkeleton v-for="index in 6" :key="index" class="h-14" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Runs could not be read"
      :description="view.message"
      :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: refresh }]"
    />
    <template v-else>
      <UAlert
        v-if="view.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        title="Showing Runs as last read"
        :description="view.message"
        :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: refresh }]"
      />
      <UEmpty
        v-if="rows.length === 0 && (filter !== 'all' || loop)"
        icon="i-lucide-filter-x"
        title="No Runs match this filter"
        :actions="[{ label: 'Show all Runs', color: 'neutral', variant: 'outline', onClick: showAll }]"
      />
      <UEmpty
        v-else-if="rows.length === 0"
        icon="i-lucide-play"
        title="No Runs yet"
        description="Runs appear here when a Loop starts."
        :actions="[{ label: 'New run', icon: 'i-lucide-play', onClick: () => (newWork = { what: 'run' }) }]"
      />
      <div v-else ref="table">
        <RunsRunTable :rows="rows" labelledby="runs-heading" :busy="view.state === 'ready' && view.refreshing" />
        <div v-if="pages.nextCursor.value" class="pt-3">
          <UButton label="Load more" color="neutral" variant="outline" :loading="pages.loading.value" @click="loadMore" />
        </div>
      </div>
    </template>
  </div>
</template>
