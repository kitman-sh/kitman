<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { readInTurn, readValue, readView } from '~/utils/kitman-atoms'
import { teamsAtom } from '~/utils/team-atoms'
import {
  anyChoice,
  isRunListChange,
  runFilters,
  runListAtom,
  runListPagesAtom,
  runListRow,
  runListScopeOf,
  runListScopeQuery,
  runLoopChoices,
  runLoopsAtom,
  runSearchLimit,
  runScopeKey,
  scopeChoices,
  type RunListScope
} from '~/utils/run-list'

const props = defineProps<{ readonly workspaceId: string }>()

const route = useRoute()

const newWork = useNewWork()

const router = useRouter()

const scope = computed(() => runListScopeOf(route.query))

const narrow = (change: Partial<RunListScope>) =>
  router.replace({ query: { ...route.query, ...runListScopeQuery({ ...scope.value, ...change }) } })

const filter = computed({ get: () => scope.value.filter, set: next => narrow({ filter: next }) })

const fromChoice = (value: string) => (value === anyChoice ? '' : value)

const loop = computed({ get: () => scope.value.loop || anyChoice, set: next => narrow({ loop: fromChoice(next) }) })

const team = computed({ get: () => scope.value.team || anyChoice, set: next => narrow({ team: fromChoice(next) }) })

const searchInput = ref(scope.value.search)

const search = refDebounced(searchInput, 300)

watch(search, next => {
  if (next !== scope.value.search) narrow({ search: next })
})

watch(
  () => scope.value.search,
  next => {
    if (next !== search.value) searchInput.value = next
  }
)

const narrowed = computed(() => runScopeKey(scope.value) !== '')

const showAll = () => {
  searchInput.value = ''
  narrow({ filter: 'all', loop: '', team: '', search: '' })
}

const loops = useAtomValue(() => runLoopsAtom(props.workspaceId))

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const loopItems = computed(() =>
  scopeChoices(
    'Every Loop',
    [
      ...runLoopChoices(readValue(readView(loops.value)) ?? [], scope.value.team),
      ...rows.value.map(row => ({ id: row.loopId, title: row.loop }))
    ],
    scope.value.loop
  )
)

const teamItems = computed(() =>
  scopeChoices(
    'Every Team',
    (readValue(readView(teams.value))?.items ?? []).map(({ id, name }) => ({ id, title: name })),
    scope.value.team
  )
)

const atom = () => runListAtom(props.workspaceId)(runScopeKey(scope.value))

const list = useAtomValue(atom)

const view = computed(() => readView(list.value))

const pages = useLaterPages(
  () => runListPagesAtom(props.workspaceId)(runScopeKey(scope.value)),
  () => view.value
)

const now = useNow({ interval: 30_000 })

const rows = computed(() => (readValue(view.value)?.items ?? []).map(item => runListRow(item, now.value)))

const registry = injectRegistry()

const refresh = () => void readInTurn(registry, atom())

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
    <div class="kitman-runs-filters">
      <UInput
        v-model="searchInput"
        type="search"
        icon="i-lucide-search"
        placeholder="Search by Task or Loop"
        aria-label="Search Runs"
        :maxlength="runSearchLimit"
        class="kitman-runs-search"
      />
      <USelect v-model="loop" :items="loopItems" icon="i-lucide-repeat" aria-label="Loop" class="kitman-runs-select" />
      <USelect v-model="team" :items="teamItems" icon="i-lucide-users" aria-label="Team" class="kitman-runs-select" />
    </div>
    <CommonFilterChips
      v-model="filter"
      label="Status"
      :items="runFilters.map(item => ({ value: item.id, label: item.label }))"
    />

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
        v-if="rows.length === 0 && narrowed"
        icon="i-lucide-filter-x"
        title="No Runs match this filter"
        :actions="[{ label: 'Show all Runs', color: 'neutral', variant: 'outline', onClick: showAll }]"
      />
      <UEmpty
        v-else-if="rows.length === 0"
        title="No Runs yet"
        description="Runs appear here when a Loop starts."
        :actions="[{ label: 'New run', icon: 'i-lucide-play', variant: 'soft', onClick: () => (newWork = { what: 'run' }) }]"
      >
        <template #leading><CommonKitman class="kitman-empty-dog wag-slow blink" /></template>
      </UEmpty>
      <div v-else ref="table">
        <RunsRunTable :rows="rows" labelledby="runs-heading" :busy="view.state === 'ready' && view.refreshing" />
        <div class="kitman-runs-pager">
          <span class="kitman-runs-num" aria-live="polite">
            {{ rows.length }} {{ rows.length === 1 ? 'Run' : 'Runs' }} shown{{ pages.nextCursor.value ? '' : ', all of them' }}
          </span>
          <UButton
            v-if="pages.nextCursor.value"
            label="Load more"
            color="neutral"
            variant="outline"
            :loading="pages.loading.value"
            @click="loadMore"
          />
        </div>
      </div>
    </template>
  </div>
</template>
