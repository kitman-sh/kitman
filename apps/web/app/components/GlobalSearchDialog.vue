<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { AuthSessionSetupGuidance } from '~~/shared/types/auth-session'
import type { NavigationTeam, NavigationView } from '~~/shared/types/route-contract'
import { characterKeys } from '~/composables/use-shortcuts'
import {
  loadsMoreResults,
  paletteCommands,
  palettePermissions,
  searchResultRow,
  similarResultRow,
  type Command,
  type CreateWhat,
  type SearchRow
} from '~/utils/command-palette'
import {
  dedupeRelatedItems,
  hasSearchWords,
  RelatedWorkGroupLabel,
  RelatedWorkLexicalNotice
} from '~/utils/similar'
import { visionsAtom } from '~/utils/visions'
import { readValue, readView } from '~/utils/kitman-atoms'
import { missionsAtom } from '~/utils/missions'

const props = defineProps<{
  readonly setupGuidance: AuthSessionSetupGuidance | null
  readonly workspaceLabel?: string
  /** The Team search reads through; results cover the whole workspace. */
  readonly searchTeamId: string
  readonly searchTeamKey?: string | undefined
  /** The Team the current page is scoped to; undefined searches the whole Workspace for Related work. */
  readonly scopeTeamId?: string | undefined
  readonly returnFocusSelector?: string
  readonly teams: readonly NavigationTeam[]
  readonly views: readonly NavigationView[]
  /** Called once the palette has closed and given focus back. */
  readonly create: (what: CreateWhat) => void
}>()

const emit = defineEmits<{
  close: []
}>()

const route = useRoute()

const selectedWorkspaceId = useSelectedWorkspaceId()

const authSession = useAuthSessionQuery(selectedWorkspaceId)

const globalSearchOpen = ref(true)

const globalSearchQuery = ref('')

const globalSearch = useGlobalSearchQuery(
  selectedWorkspaceId,
  computed(() => props.searchTeamId),
  authSession,
  globalSearchQuery,
  globalSearchOpen
)

const similarSearch = useSimilarSearchQuery(
  selectedWorkspaceId,
  computed(() => props.scopeTeamId),
  globalSearchQuery,
  globalSearchOpen
)

const hasRelatedWords = computed(() => hasSearchWords(globalSearchQuery.value))

const paletteTask = usePaletteTask()

const taskCommand = useTaskCommand()

const projects = useAtomValue(() => missionsAtom(selectedWorkspaceId.value))

const visions = useAtomValue(() => visionsAtom(selectedWorkspaceId.value))

const commands = computed(() =>
  paletteCommands({
    path: route.path,
    query: route.query,
    teams: props.teams,
    views: props.views,
    ...(paletteTask.value === undefined ? undefined : { task: paletteTask.value }),
    permissions: palettePermissions(authSession.data.value),
    projects: readValue(readView(projects.value))?.items ?? [],
    visions: readValue(readView(visions.value))?.items ?? [],
    search: globalSearchQuery.value
  })
)

const globalSearchResults = computed(() => globalSearch.groups.value.flatMap(group => group.results))

/** Search results the commands do not already lead to, as rows of the same list. */
const searchRows = computed<readonly SearchRow[]>(() => {
  if (globalSearchQuery.value.trim() === '') return []

  const reached = new Set(commands.value.flatMap(command => (command.run.kind === 'go' ? [command.run.to] : [])))

  return globalSearchResults.value
    .map(result => searchResultRow(result, props.searchTeamKey))
    .filter(row => row.run.kind !== 'go' || !reached.has(row.run.to))
})

/** Related work from similar(), excluding Tasks already shown in navigation results. */
const relatedItems = computed(() => {
  if (!hasRelatedWords.value) return []

  const items = similarSearch.data.value?.items ?? []

  if (items.length === 0) return []

  const navTaskIds = new Set(
    globalSearchResults.value.filter(result => result.kind === 'task').map(result => result.id)
  )

  const navTos = new Set(
    [...commands.value, ...searchRows.value].flatMap(row => (row.run.kind === 'go' ? [row.run.to] : []))
  )

  return dedupeRelatedItems(items, navTaskIds, navTos)
})

const relatedItemByRowId = computed(() => new Map(relatedItems.value.map(item => [`similar:${item.kind}:${item.id}`, item])))

const relatedRows = computed<readonly SearchRow[]>(() =>
  relatedItems.value.flatMap(item => {
    const row = similarResultRow(item, props.teams)

    return row === undefined ? [] : [row]
  })
)

const rows = computed(() =>
  [...commands.value, ...searchRows.value, ...relatedRows.value].map((row, index) => ({
    ...row,
    optionId: `command-palette-option-${index}`
  }))
)

const groups = computed(() =>
  rows.value.reduce<{ readonly label: string; readonly rows: (typeof rows.value)[number][] }[]>((grouped, row) => {
    const last = grouped.at(-1)

    if (last?.label === row.group) last.rows.push(row)
    else grouped.push({ label: row.group, rows: [row] })

    return grouped
  }, [])
)

const active = ref(0)

watch(globalSearchQuery, () => {
  active.value = 0
})

watch(
  () => rows.value.length,
  count => {
    if (active.value >= count) active.value = Math.max(0, count - 1)
  }
)

const activeId = computed(() => rows.value[active.value]?.optionId)

const moveTo = (index: number) => {
  const count = rows.value.length

  if (count === 0) return

  active.value = (index + count) % count
  void nextTick(() => document.getElementById(activeId.value ?? '')?.scrollIntoView({ block: 'nearest' }))
}

const dialogRef = useTemplateRef<HTMLDialogElement>('dialog')

const resultsRef = useTemplateRef<HTMLElement>('results')

const moreRef = useTemplateRef<HTMLElement>('more')

const moreInView = ref(false)

let rowsAtLastLoad: number | undefined

useIntersectionObserver(
  moreRef,
  ([entry]) => {
    moreInView.value = entry?.isIntersecting === true
    rowsAtLastLoad = undefined
  },
  { root: resultsRef, rootMargin: '0px 0px 120px 0px' }
)

// The observer does not report an element that unmounts.
watch(moreRef, element => {
  if (element !== null) return
  moreInView.value = false
  rowsAtLastLoad = undefined
})

// Rows a page adds may leave the end still in view, which the observer does not report again.
watchEffect(() => {
  if (
    !loadsMoreResults({
      endInView: moreInView.value,
      hasNextPage: globalSearch.hasNextPage.value,
      loading: globalSearch.isFetchingNextPage.value,
      failed: globalSearch.loadMoreError.value !== undefined,
      rows: rows.value.length,
      rowsAtLastLoad
    })
  )
    return

  rowsAtLastLoad = rows.value.length
  void globalSearch.fetchNextPage()
})

const returnFocusRef = ref<HTMLElement | null>(null)

let afterClose: (() => void) | undefined

function captureReturnFocus() {
  const activeElement = document.activeElement

  if (activeElement instanceof HTMLElement && activeElement !== document.body) {
    returnFocusRef.value = activeElement

    return
  }

  const trigger = document.querySelector<HTMLElement>('#global-search-trigger')

  if (trigger) {
    returnFocusRef.value = trigger
  }
}

function resolveReturnFocus() {
  if (props.returnFocusSelector?.length) {
    const selected = document.querySelector<HTMLElement>(props.returnFocusSelector)

    if (selected) return selected
  }

  if (returnFocusRef.value?.isConnected === true) return returnFocusRef.value

  return document.querySelector<HTMLElement>('#global-search-trigger')
}

onMounted(() => {
  const dialog = dialogRef.value
  captureReturnFocus()

  if (dialog && !dialog.open) dialog.showModal()
  void nextTick(() => document.getElementById('global-search-input')?.focus())
})

function closeDialog() {
  globalSearchOpen.value = false
  globalSearchQuery.value = ''

  const then = afterClose

  void nextTick(() => {
    resolveReturnFocus()?.focus({ preventScroll: true })
    then?.()
  })
  emit('close')
}

function requestClose() {
  const dialog = dialogRef.value

  if (dialog?.open) {
    dialog.close()

    return
  }

  closeDialog()
}

const toast = useToast()

const address = useAppAddress()

const copyLink = async (key: string) => {
  try {
    await navigator.clipboard.writeText(address.url(`/work/tasks/${encodeURIComponent(key)}`))
    toast.add({ title: `Link to ${key} copied`, icon: 'i-lucide-link' })
  } catch {
    toast.add({ title: 'The link was not copied', color: 'error', icon: 'i-lucide-circle-alert' })
  }
}

function run(row: Command | undefined) {
  if (row === undefined) return

  const clickedRelated = relatedItemByRowId.value.get(row.id)

  if (clickedRelated !== undefined) similarSearch.recordClick(clickedRelated)

  const { run: does } = row

  switch (does.kind) {
    case 'go':
      afterClose = () => void navigateTo(does.to)
      break
    case 'create':
      afterClose = () => props.create(does.what)
      break
    case 'task': {
      const { action, taskId, key } = does

      afterClose =
        action === 'copy-link' ? () => void copyLink(key) : () => (taskCommand.value = { taskId, action })
      break
    }
  }

  requestClose()
}

function onKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    requestClose()

    return
  }

  const next = new Map([
    ['ArrowDown', active.value + 1],
    ['ArrowUp', active.value - 1],
    ['Home', 0],
    ['End', rows.value.length - 1]
  ]).get(event.key)

  if (next !== undefined) {
    event.preventDefault()
    moveTo(next)
  } else if (event.key === 'Enter') {
    event.preventDefault()
    run(rows.value[active.value])
  }
}
</script>

<template>
  <dialog
    id="global-search-dialog"
    ref="dialog"
    class="kitman-palette m-auto w-full max-w-2xl overflow-hidden rounded-lg border border-muted bg-default p-0 text-default shadow-xl backdrop:bg-default/80 backdrop:backdrop-blur-sm"
    aria-label="Command palette"
    @close="closeDialog"
  >
    <div class="kitman-palette-input">
      <UIcon name="i-lucide-search" class="size-4 shrink-0 text-muted" aria-hidden="true" />
      <input
        id="global-search-input"
        v-model="globalSearchQuery"
        role="combobox"
        aria-expanded="true"
        aria-autocomplete="list"
        aria-controls="command-palette-list"
        :aria-activedescendant="activeId"
        aria-label="Search or run a command"
        placeholder="Search or type a command"
        autocomplete="off"
        spellcheck="false"
        @keydown="onKeydown"
      >
      <UButton
        icon="i-lucide-x"
        color="neutral"
        variant="ghost"
        size="xs"
        aria-label="Close the palette"
        type="button"
        @click="requestClose"
      />
    </div>
    <p v-if="paletteTask" class="kitman-palette-context">
      Acting on <strong>{{ paletteTask.key }}</strong> <span class="truncate">{{ paletteTask.title }}</span>
    </p>

    <div ref="results" class="kitman-palette-results">
      <p v-if="setupGuidance" class="px-3 py-2 text-sm text-muted" role="status">
        {{ setupGuidance.workspaceHint }}
      </p>
      <div id="command-palette-list" role="listbox" aria-label="Commands">
        <div
          v-for="(group, groupIndex) in groups"
          :key="`${group.label}-${groupIndex}`"
          role="group"
          :aria-labelledby="`command-palette-group-${groupIndex}`"
        >
          <div :id="`command-palette-group-${groupIndex}`" class="kitman-palette-group">
            <span>{{ group.label }}</span>
            <span
              v-if="group.label === RelatedWorkGroupLabel && similarSearch.mode.value === 'lexical_only'"
              class="ms-2 font-normal text-muted"
            >
              {{ RelatedWorkLexicalNotice }}
            </span>
          </div>
          <div
            v-for="row in group.rows"
            :id="row.optionId"
            :key="row.id"
            role="option"
            class="kitman-palette-option"
            :aria-selected="row.optionId === activeId"
            @click="run(row)"
            @mousemove="active = rows.indexOf(row)"
          >
            <UIcon
              :name="row.icon"
              class="size-4 shrink-0 text-muted"
              :style="'iconColor' in row && row.iconColor ? { color: row.iconColor } : undefined"
              aria-hidden="true"
            />
            <span v-if="'lead' in row && row.lead" class="shrink-0 font-mono text-xs text-muted">{{ row.lead }}</span>
            <span class="min-w-0 flex-1 truncate">{{ row.label }}</span>
            <span v-if="'detail' in row && row.detail" class="max-w-[40%] shrink-0 truncate text-xs text-muted">
              {{ row.detail }}
            </span>
            <CommonKeycaps v-if="row.keys.length" :keys="row.keys" aria-hidden="true" />
          </div>
        </div>
      </div>
      <div v-if="globalSearch.isPending.value || similarSearch.isPending.value" class="space-y-2 p-2" aria-hidden="true">
        <USkeleton v-for="item in 2" :key="item" class="h-8" />
      </div>
      <p v-else-if="rows.length === 0" class="px-3 py-6 text-center text-sm text-muted" role="status">
        Nothing in {{ workspaceLabel ?? 'the selected Workspace' }} matches “{{ globalSearchQuery }}”.
      </p>
      <p v-if="globalSearch.loadMoreError.value" class="px-3 py-2 text-sm text-error" role="alert">
        More matching results could not be loaded.
        <UButton color="neutral" variant="link" size="sm" @click="globalSearch.fetchNextPage()">Try again</UButton>
      </p>
      <div v-else-if="globalSearch.hasNextPage.value" ref="more" class="space-y-2 p-2" aria-hidden="true">
        <USkeleton class="h-8" />
      </div>
    </div>

    <div
      v-if="similarSearch.loadMoreError.value && hasRelatedWords"
      class="border-t border-muted px-3 py-2 text-sm text-error"
      role="alert"
    >
      More related work could not be loaded.
      <UButton color="neutral" variant="link" size="sm" @click="similarSearch.fetchNextPage()">Try again</UButton>
    </div>
    <div v-else-if="similarSearch.hasNextPage.value && hasRelatedWords" class="border-t border-muted px-2 py-1">
      <UButton
        color="neutral"
        variant="ghost"
        size="xs"
        :loading="similarSearch.isFetchingNextPage.value"
        label="Load more related work"
        @click="similarSearch.fetchNextPage()"
      />
    </div>

    <footer class="kitman-palette-foot" aria-hidden="true">
      <span><CommonKeycaps :keys="['arrowup', 'arrowdown']" /> move</span>
      <span><CommonKeycaps :keys="['enter']" /> open</span>
      <span><CommonKeycaps :keys="['escape']" /> close</span>
      <span v-if="characterKeys"><CommonKeycaps :keys="['?']" /> all shortcuts</span>
    </footer>
  </dialog>
</template>
