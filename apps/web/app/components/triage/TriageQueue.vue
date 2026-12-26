<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import TaskShortcuts from '~/components/tasks/TaskShortcuts.vue'
import { keyIsTaken } from '~/composables/use-task-list-keys'
import { readValue, readView } from '~/utils/kitman-atoms'
import { normalizeRouteQuery } from '~/utils/route-query'
import { triageAtom } from '~/utils/triage-atoms'
import { onDutyFor, triageCommandFor, triageSelection, triageShortcuts, whyHere } from '~/utils/triage-view'
import TriageActions from './TriageActions.vue'

// The Task, with its editor, loads when one is opened, not with the list.
const TaskPage = defineAsyncComponent(() => import('~/components/tasks/TaskPage.vue'))

/** One Team's Triage, or every Team of mine when `teamId` is left out. */
const props = defineProps<{ workspaceId: string; teamId?: string }>()

const route = useRoute()

const router = useRouter()

const showSnoozed = computed({
  get: () => route.query.snoozed === 'true',
  set: value => router.replace({ query: { ...route.query, snoozed: value ? 'true' : undefined } })
})

const atom = () => triageAtom(props.workspaceId)(props.teamId ?? '')(showSnoozed.value)

const list = useAtomValue(atom)

const view = computed(() => readView(list.value))

const items = computed(() => readValue(view.value)?.items ?? [])

const keys = computed(() => items.value.map(task => task.key))

const people = useWorkspacePeople(() => props.workspaceId)

const personName = (userId: string) => people.value.find(person => person.id === userId)?.name

/** Who takes the next Task in each listed Team's Triage. */
const onDuty = computed(() => {
  const duty = readValue(view.value)?.onDuty ?? []

  const teams = new Map(items.value.map(task => [task.team.id, task.team]))

  if (props.teamId !== undefined) teams.set(props.teamId, { id: props.teamId, key: '', name: '' })

  return [...teams.values()].flatMap(team => {
    const name = onDutyFor({ team }, duty, personName)

    return name === undefined ? [] : [{ team: team.key, name }]
  })
})

const registry = injectRegistry()

const refresh = () => registry.refresh(atom())

const wide = useWideLayout()

const openKey = computed(() => normalizeRouteQuery(route.query).task)

/** The open Task as last listed, so the pane stays put while the list is read again. */
const shown = ref<TeamTask>()

watch(
  [openKey, items],
  ([key, listed]) => {
    const kept = shown.value?.key === key ? shown.value : undefined

    shown.value = key === undefined ? undefined : (listed.find(task => task.key === key) ?? kept)
  },
  { immediate: true }
)

const listElement = useTemplateRef<HTMLElement>('list')

const rowLink = (key: string) =>
  listElement.value?.querySelector<HTMLElement>(`[data-triage-row="${CSS.escape(key)}"] [data-row-link]`)

const openTask = async (key: string) => {
  await router[wide.value ? 'replace' : 'push']({ query: { ...route.query, task: key } })
  await nextTick()
  rowLink(key)?.focus()
}

const onRowClick = (task: TeamTask, event: MouseEvent) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return

  event.preventDefault()
  void openTask(task.key)
}

const close = async () => {
  const key = openKey.value

  if (key === undefined) return

  const { task: _, ...query } = route.query

  await router.replace({ query })
  await nextTick()
  rowLink(key)?.focus()
}

/** On a wide screen the oldest Task opens at once, so triage starts from the keyboard. */
watch(
  keys,
  async (now, before = []) => {
    const open = openKey.value
    const next = triageSelection({ before, now, open, wide: wide.value })

    if (next === open) return

    if (next === undefined) await close()
    else await openTask(next)
  },
  { immediate: true }
)

const menus = reactive({ accept: false, decline: false, duplicate: false, snooze: false, move: false })

const { undo } = useTriage()

const shortcutsOpen = ref(false)

const onKey = (event: KeyboardEvent) => {
  if (keyIsTaken(event)) return

  const command = triageCommandFor(event.key.toLowerCase())
  const open = shown.value

  switch (command) {
    case 'next':
    case 'previous': {
      const index = open === undefined ? -1 : keys.value.indexOf(open.key)
      const next = keys.value[command === 'next' ? index + 1 : Math.max(index - 1, 0)]

      if (next === undefined) return

      void openTask(next)
      break
    }

    case 'accept':
    case 'decline':
    case 'duplicate':
    case 'snooze':
    case 'move':
      if (open === undefined) return

      menus[command] = true
      break
    case 'undo':
      void undo()
      break
    case 'help':
      shortcutsOpen.value = true
      break
    default:
      return
  }

  event.preventDefault()
}

onMounted(() => window.addEventListener('keydown', onKey))

onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <div class="kitman-triage">
    <div class="kitman-triage-toolbar">
      <USwitch v-model="showSnoozed" label="Show snoozed" size="sm" />
      <p v-for="duty in onDuty" :key="duty.team" class="text-sm text-muted">
        <UIcon name="i-lucide-user-round-check" class="size-4 align-text-bottom" aria-hidden="true" />
        {{ duty.name }} is next on triage duty<template v-if="!teamId"> for {{ duty.team }}</template>
      </p>
      <UButton
        icon="i-lucide-keyboard"
        color="neutral"
        variant="ghost"
        size="sm"
        class="ms-auto"
        aria-label="Triage keyboard shortcuts"
        @click="shortcutsOpen = true"
      />
    </div>
    <div class="kitman-triage-split" :class="{ 'is-open': shown, 'is-wide': wide }">
      <div v-show="wide || !shown" class="kitman-triage-split-list">
        <div v-if="view.state === 'loading'" class="space-y-2 p-3" aria-busy="true" aria-label="Loading Triage">
          <USkeleton v-for="index in 5" :key="index" class="h-10" />
        </div>
        <UAlert
          v-else-if="view.state === 'failed'"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="Triage could not be read"
          :description="view.message"
          :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
        />
        <template v-else>
          <UAlert
            v-if="view.state === 'stale'"
            color="warning"
            variant="soft"
            icon="i-lucide-cloud-off"
            title="Showing Triage as last read"
            :description="view.message"
            :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
          />
          <UEmpty
            v-if="items.length === 0"
            :title="showSnoozed ? 'Nothing waiting or snoozed' : 'Triage is clear'"
            description="Tasks from Events, other Teams and Runs nobody launched land here first, to be accepted, declined or snoozed."
          >
            <template #leading><CommonKitman class="kitman-empty-dog dream-breath" asleep /></template>
          </UEmpty>
          <section v-else aria-labelledby="triage-waiting">
            <h2 id="triage-waiting" class="kitman-task-group">
              <UIcon name="i-lucide-funnel" class="size-4 text-muted" aria-hidden="true" />
              <span>Waiting, oldest first</span>
              <span class="text-muted">{{ items.length }}</span>
            </h2>
            <ol ref="list" class="kitman-triage-list">
              <li
                v-for="task in items"
                :key="task.id"
                class="kitman-triage-row"
                :class="{ 'is-open': task.key === openKey }"
                :data-triage-row="task.key"
              >
                <ULink
                  :to="{ query: { ...route.query, task: task.key } }"
                  :aria-current="task.key === openKey ? 'true' : undefined"
                  class="kitman-triage-row-link"
                  data-row-link
                  @click="onRowClick(task, $event)"
                >
                  <span class="kitman-task-key">{{ task.key }}</span>
                  <span class="kitman-task-title">{{ task.title }}</span>
                </ULink>
                <span class="kitman-triage-row-meta">
                  <span class="kitman-label-chip">
                    <span class="kitman-label-dot" :style="{ background: task.type.color }" />
                    {{ task.type.name }}
                  </span>
                  <span class="truncate">{{ whyHere(task) }}</span>
                  <CommonTimestamp :at="task.createdAt" class="shrink-0" />
                  <UIcon
                    v-if="task.snoozedUntil && new Date(task.snoozedUntil) > new Date()"
                    name="i-lucide-alarm-clock"
                    class="size-3.5 shrink-0"
                    aria-label="Snoozed"
                  />
                </span>
              </li>
            </ol>
          </section>
        </template>
      </div>
      <aside v-if="shown" class="kitman-triage-pane" :aria-label="shown.key">
        <div class="kitman-task-pane-bar">
          <UButton
            v-if="!wide"
            icon="i-lucide-arrow-left"
            label="Back to Triage"
            color="neutral"
            variant="ghost"
            size="sm"
            class="me-auto"
            @click="close"
          />
          <UButton
            :to="`/work/tasks/${encodeURIComponent(shown.key)}`"
            icon="i-lucide-maximize-2"
            label="Open full page"
            color="neutral"
            variant="ghost"
            size="sm"
          />
        </div>
        <TriageActions
          :key="shown.id"
          v-model:accept-open="menus.accept"
          v-model:decline-open="menus.decline"
          v-model:duplicate-open="menus.duplicate"
          v-model:snooze-open="menus.snooze"
          v-model:move-open="menus.move"
          :workspace-id="workspaceId"
          :task="shown"
        />
        <CommonMainActionScope taken>
          <TaskPage :key="shown.key" :workspace-id="workspaceId" :route-key="shown.key" in-pane hide-triage />
        </CommonMainActionScope>
      </aside>
    </div>
    <TaskShortcuts v-model:open="shortcutsOpen" :shortcuts="triageShortcuts" />
  </div>
</template>
