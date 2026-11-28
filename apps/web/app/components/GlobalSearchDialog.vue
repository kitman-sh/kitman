<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { AuthSessionSetupGuidance } from '~~/shared/types/auth-session'
import type { GlobalSearchKind } from '~~/shared/types/global-search'
import type { NavigationTeam, NavigationView } from '~~/shared/types/route-contract'
import { characterKeys } from '~/composables/use-shortcuts'
import { paletteCommands, palettePermissions, type Command, type CreateWhat } from '~/utils/command-palette'
import { initiativesAtom } from '~/utils/initiatives'
import { readValue, readView } from '~/utils/kitman-atoms'
import { projectsAtom } from '~/utils/projects'
import { searchResultTo } from '~/utils/route-team'

const props = defineProps<{
  readonly setupGuidance: AuthSessionSetupGuidance | null
  readonly workspaceLabel?: string
  /** The Team search reads through; results cover the whole workspace. */
  readonly searchTeamId: string
  readonly searchTeamKey?: string | undefined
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

const paletteTask = usePaletteTask()

const taskCommand = useTaskCommand()

const projects = useAtomValue(() => projectsAtom(selectedWorkspaceId.value))

const initiatives = useAtomValue(() => initiativesAtom(selectedWorkspaceId.value))

const commands = computed(() =>
  paletteCommands({
    path: route.path,
    query: route.query,
    teams: props.teams,
    views: props.views,
    ...(paletteTask.value === undefined ? undefined : { task: paletteTask.value }),
    permissions: palettePermissions(authSession.data.value),
    projects: readValue(readView(projects.value))?.items ?? [],
    initiatives: readValue(readView(initiatives.value))?.items ?? [],
    search: globalSearchQuery.value
  })
)

const searchIcons = {
  task: 'i-lucide-circle-dot',
  loop: 'i-lucide-repeat',
  runner: 'i-lucide-server',
  approval: 'i-lucide-check-check',
  context: 'i-lucide-brain',
  docs: 'i-lucide-book-open',
  settings: 'i-lucide-settings'
} satisfies Record<GlobalSearchKind, string>

/** Search results the commands do not already lead to, as rows of the same list. */
const searchRows = computed<readonly (Command & { readonly detail?: string })[]>(() => {
  if (globalSearchQuery.value.trim() === '') return []

  const reached = new Set(commands.value.flatMap(command => (command.run.kind === 'go' ? [command.run.to] : [])))

  return globalSearch.groups.value.flatMap(group =>
    group.results
      .filter(result => !reached.has(searchResultTo(result, props.searchTeamKey)))
      .map(result => ({
        id: `search:${result.kind}:${result.id}`,
        group: group.label,
        label: result.title,
        detail: result.subtitle,
        icon: searchIcons[result.kind],
        keys: [],
        run: { kind: 'go', to: searchResultTo(result, props.searchTeamKey) }
      }))
  )
})

const rows = computed(() =>
  [...commands.value, ...searchRows.value].map((row, index) => ({ ...row, optionId: `command-palette-option-${index}` }))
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

const copyLink = async (key: string) => {
  try {
    await navigator.clipboard.writeText(new URL(`/work/tasks/${encodeURIComponent(key)}`, window.location.origin).href)
    toast.add({ title: `Link to ${key} copied`, icon: 'i-lucide-link' })
  } catch {
    toast.add({ title: 'The link was not copied', color: 'error', icon: 'i-lucide-circle-alert' })
  }
}

function run(row: Command | undefined) {
  if (row === undefined) return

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

    <div class="kitman-palette-results">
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
          <div :id="`command-palette-group-${groupIndex}`" class="kitman-palette-group">{{ group.label }}</div>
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
            <UIcon :name="row.icon" class="size-4 shrink-0 text-muted" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate">
              {{ row.label }}
              <span v-if="'detail' in row && row.detail" class="text-xs text-muted"> {{ row.detail }}</span>
            </span>
            <span v-if="row.keys.length" class="flex gap-0.5" aria-hidden="true">
              <UKbd v-for="key in row.keys" :key="key" :value="key" />
            </span>
          </div>
        </div>
      </div>
      <div v-if="globalSearch.isPending.value" class="space-y-2 p-2" aria-hidden="true">
        <USkeleton v-for="item in 2" :key="item" class="h-8" />
      </div>
      <p v-else-if="rows.length === 0" class="px-3 py-6 text-center text-sm text-muted" role="status">
        Nothing in {{ workspaceLabel ?? 'the selected Workspace' }} matches “{{ globalSearchQuery }}”.
      </p>
      <div v-if="globalSearch.hasNextPage.value || globalSearch.loadMoreError.value" class="space-y-2 p-2">
        <p v-if="globalSearch.loadMoreError.value" class="text-sm text-error" role="alert">
          Older matching results could not be loaded.
        </p>
        <UButton
          v-if="globalSearch.hasNextPage.value"
          color="neutral"
          variant="outline"
          size="sm"
          block
          :loading="globalSearch.isFetchingNextPage.value"
          @click="globalSearch.fetchNextPage()"
        >
          Load more results
        </UButton>
      </div>
    </div>

    <footer class="kitman-palette-foot" aria-hidden="true">
      <span><UKbd value="↑" /><UKbd value="↓" /> move</span>
      <span><UKbd value="Enter" /> open</span>
      <span><UKbd value="Esc" /> close</span>
      <span v-if="characterKeys"><UKbd value="?" /> all shortcuts</span>
    </footer>
  </dialog>
</template>
