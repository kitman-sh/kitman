<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { InboxFilter, InboxItem } from '@kitman/core'
import * as Cause from 'effect/Cause'
import * as Exit from 'effect/Exit'
import {
  answerRunAtom,
  changeInboxAtom,
  InboxChangedInPart,
  inboxAtom,
  inboxQuestionsAtom,
  type InboxChange
} from '~/utils/inbox-atoms'
import {
  compactRowAction,
  type CompactRowAction,
  focusAfterLeaving,
  inboxCommandFor,
  inboxOutcomes,
  inboxRows,
  inboxTask,
  rowFor,
  snoozeMenu,
  subjectKey,
  undoOf,
  type InboxRow,
  type InboxRowAction
} from '~/utils/inbox-view'
import { failureCode, failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { questionSource, questionView, type QuestionView } from '~/utils/questionnaire'
import { normalizeRouteQuery } from '~/utils/route-query'
import { focusAfter } from '~/utils/task-list-keys'
import { keyIsTaken } from '~/composables/use-task-list-keys'
import InboxDetail from './InboxDetail.vue'
import InboxSnoozeDateModal from './InboxSnoozeDateModal.vue'

const props = defineProps<{ workspaceId: string; userId: string; filter: InboxFilter }>()

const emit = defineEmits<{ help: [] }>()

const emptyTitle: Record<InboxFilter, string> = {
  inbox: 'You’re all caught up.',
  unread: 'Nothing unread.',
  snoozed: 'Nothing snoozed.',
  done: 'Nothing done yet.'
}

const list = useAtomValue(() => inboxAtom(props.workspaceId)(props.userId)(props.filter))

const view = computed(() => readView(list.value))

const items = computed(() => readValue(view.value)?.items ?? [])

const askingRuns = computed(() =>
  items.value.flatMap(item => (item.action === 'answer' && item.subject.kind === 'run' ? [item.subject.id] : [])).join(',')
)

const questions = useAtomValue(() => inboxQuestionsAtom(askingRuns.value))

const runsAsking = computed(() => readValue(readView(questions.value)))

/** Questions answered here, gone from the list before the Inbox is read again. */
const answered = ref<ReadonlySet<string>>(new Set())

const rows = computed(() =>
  inboxRows(items.value, { questionsOf: runId => runsAsking.value?.get(runId)?.questions, answered: answered.value })
)

/** Every open Question in the listed Runs, in the Inbox's order, to answer as one questionnaire. */
const openQuestions = computed(() =>
  rows.value.flatMap(row => row.items).flatMap(item => {
    const shown = item.action === 'answer' && item.subject.kind === 'run' ? runsAsking.value?.get(item.subject.id) : undefined

    if (shown === undefined) return []

    const task = inboxTask(item)

    return shown.questions
      .filter(question => question.status === 'open' && !answered.value.has(question.id))
      .map(question => questionView(question, questionSource(shown, question.stepKey, task)))
  })
)

const questionnaireOpen = ref(false)

/** The questions the questionnaire asks, fixed while it is open so an answer does not reorder them. */
const questionnaire = ref<readonly QuestionView[]>([])

const openQuestionnaire = () => {
  questionnaire.value = openQuestions.value
  questionnaireOpen.value = true
}

const finishQuestionnaire = () => {
  questionnaireOpen.value = false
  toast.add({ title: 'All answered', description: 'Each Run carries on.', icon: 'i-lucide-check' })
}

const keys = computed(() => rows.value.map(row => row.key))

const registry = injectRegistry()

const refresh = () => registry.refresh(inboxAtom(props.workspaceId)(props.userId)(props.filter))

const write = useAtomSet(() => changeInboxAtom, { mode: 'promiseExit' })

const toast = useToast()

/** What read, snooze and done act on: a row's every item. */
type Target = {
  readonly key: string
  readonly headline: string
  readonly unread: number
  readonly subjects: readonly InboxItem['subject'][]
}

const targetOfRow = (row: InboxRow): Target => ({
  key: row.key,
  headline: row.headline,
  unread: row.unread,
  subjects: row.items.map(item => item.subject)
})

const lastUndoable = ref<{ readonly target: Target; readonly change: InboxChange }>()

/** Sends the change and resolves the part of the target it changed, which is none when it failed at once. */
const change = async (target: Target, inboxChange: InboxChange, undoable = false): Promise<Target | undefined> => {
  const exit = await write({
    workspaceId: props.workspaceId,
    userId: props.userId,
    subjects: target.subjects,
    change: inboxChange
  })

  if (Exit.isSuccess(exit)) return target

  const failure = Cause.squash(exit.cause)
  const part = failure instanceof InboxChangedInPart ? failure : undefined
  const changed = part === undefined ? undefined : { ...target, subjects: part.changed }

  if (changed !== undefined && undoable) lastUndoable.value = { target: changed, change: inboxChange }

  toast.add({
    title: `${target.headline} was ${changed === undefined ? 'not changed' : 'changed only in part'}`,
    description:
      part === undefined || changed === undefined
        ? failureMessage(exit.cause)
        : `${changed.subjects.length} of ${target.subjects.length} items changed. ${failureMessage(Cause.fail(part.cause))}`,
    color: 'error',
    icon: 'i-lucide-circle-alert',
    ...(changed !== undefined && undoable
      ? { actions: [{ label: 'Undo (Z)', color: 'neutral' as const, variant: 'outline' as const, onClick: () => void undo() }] }
      : undefined)
  })

  return changed
}

const toggleRead = (target: Target) => change(target, { kind: target.unread > 0 ? 'read' : 'unread' })

const route = useRoute()

const router = useRouter()

const wide = useWideLayout()

const openKey = computed(() => normalizeRouteQuery(route.query).item)

/** The open row as last listed, and the item of it the pane shows, so the pane stays put while the list is read again. */
const shown = ref<{ readonly key: string; readonly row: InboxRow; readonly item: InboxItem }>()

const besidePane = computed(() => wide.value && shown.value !== undefined)

/** A row beside the open pane has room for one action. */
const actionsOf = (row: InboxRow): readonly (InboxRowAction & Partial<CompactRowAction>)[] => {
  if (!besidePane.value) return row.actions

  const action = compactRowAction(row)

  return action === undefined ? [] : [action]
}

const answerAllVariant = useMainActionVariant(() => openQuestions.value.length > 1 && shown.value === undefined)

const openRowKey = computed(() => rowFor(rows.value, openKey.value)?.key)

watch(
  [openKey, rows],
  ([key, listed]) => {
    const row = rowFor(listed, key)
    const kept = shown.value?.key === key ? shown.value : undefined

    if (key === undefined || row === undefined) {
      shown.value = key === undefined ? undefined : kept

      return
    }

    const named = row.items.find(item => subjectKey(item.subject) === key)
    const stillShown = row.items.find(item => kept !== undefined && subjectKey(item.subject) === subjectKey(kept.item.subject))

    shown.value = { key, row, item: named ?? stillShown ?? row.item }
  },
  { immediate: true }
)

const listElement = useTemplateRef<HTMLElement>('list')

const rowLink = (key: string) =>
  listElement.value?.querySelector<HTMLElement>(`[data-inbox-row="${CSS.escape(key)}"] [data-row-link]`)

const pane = useTemplateRef<HTMLElement>('pane')

/** Opening from the keyboard or a row's action moves focus to the item, so its action is a Tab away. */
const openItem = async (key: string, focusPane = false) => {
  await router[wide.value ? 'replace' : 'push']({ query: { ...route.query, item: key } })

  if (!focusPane) return

  await nextTick()
  pane.value?.focus()
}

const onRowClick = (row: InboxRow, event: MouseEvent) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return

  event.preventDefault()
  void openItem(row.key)
}

const close = async () => {
  const key = shown.value?.row.key

  if (openKey.value === undefined) return

  const { item: _, ...query } = route.query

  await router.replace({ query })
  await nextTick()

  if (key !== undefined) rowLink(key)?.focus()
}

/** Opening a row reads it. */
let markedRead: string | undefined

/** The open row that opening read; the Unread list drops it, but it stays open. */
let readOnOpening: string | undefined

watch(shown, open => {
  const key = open?.row.key

  if (key !== readOnOpening) readOnOpening = undefined

  if (open !== undefined && key !== markedRead && open.row.unread > 0) {
    readOnOpening = key
    void change(targetOfRow(open.row), { kind: 'read' }).then(read => {
      if (read === undefined && readOnOpening === key) readOnOpening = undefined
    })
  }

  markedRead = key
})

/** The row to focus once the list shows it. */
const focusPending = ref<string>()

/** When the open item leaves the list, its row stays open while it is listed, else the next row opens in its place. */
watch(rows, async (listed, previously) => {
  const now = listed.map(row => row.key)
  const before = previously.map(row => row.key)
  const key = shown.value?.row.key

  const leftOnReading = props.filter === 'unread' && key === readOnOpening

  if (leaving.value !== undefined && now.includes(leaving.value.key) && !before.includes(leaving.value.key))
    leaving.value = undefined

  if (
    openKey.value !== undefined &&
    key !== undefined &&
    before.includes(key) &&
    rowFor(listed, openKey.value) === undefined &&
    !leftOnReading
  ) {
    const next = now.includes(key)
      ? key
      : focusAfterLeaving(
          before.filter(candidate => candidate === key || now.includes(candidate)),
          key
        )

    if (next === undefined) await close()
    else {
      await router.replace({ query: { ...route.query, item: next } })
      await nextTick()

      if (!listElement.value?.contains(document.activeElement)) pane.value?.focus()
    }
  }

  if (focusPending.value !== undefined && now.includes(focusPending.value)) {
    const pending = focusPending.value

    focusPending.value = undefined
    await nextTick()
    rowLink(pending)?.focus()
  }
})

/** The item being marked done or snoozed, and the row focus moves on to. */
const leaving = ref<{ readonly key: string; readonly next?: string }>()

/** A Snooze menu that closes as its item leaves hands focus to the next row, not back to itself. */
const keepFocusOnLeaving = (key: string) => (event: Event) => {
  const next = leaving.value?.key === key ? leaving.value.next : undefined

  if (next === undefined) return

  event.preventDefault()
  rowLink(next)?.focus()
}

const undo = async () => {
  const last = lastUndoable.value
  const inverse = last === undefined ? undefined : undoOf(last.change)

  if (last === undefined || inverse === undefined) return

  lastUndoable.value = undefined
  leaving.value = undefined
  focusPending.value = last.target.key

  if ((await change(last.target, inverse)) === undefined) focusPending.value = undefined
}

/** Done or snooze: focus moves on to the next item, and Z takes it back. */
const leave = async (target: Target, inboxChange: InboxChange) => {
  const { key } = target
  const next = focusAfterLeaving(keys.value, key)
  const unlisted = !keys.value.includes(key)

  if (readOnOpening === key) readOnOpening = undefined

  leaving.value = next === undefined ? { key } : { key, next }

  if (next !== undefined) rowLink(next)?.focus()

  const changed = await change(target, inboxChange, true)

  if (changed !== target) {
    leaving.value = undefined

    return
  }

  lastUndoable.value = { target, change: inboxChange }

  if (unlisted && shown.value?.row.key === key) await close()

  toast.add({
    title: `${target.headline} ${inboxChange.kind === 'done' ? 'marked done' : 'snoozed'}`,
    icon: inboxChange.kind === 'done' ? 'i-lucide-check' : 'i-lucide-alarm-clock',
    actions: [{ label: 'Undo (Z)', color: 'neutral', variant: 'outline', onClick: () => void undo() }]
  })
}

const answerRun = useAtomSet(() => answerRunAtom, { mode: 'promiseExit' })

/** The row and the action whose answer is being sent. */
const answering = ref<{ readonly row: string; readonly action: string }>()

const markAnswered = (questionId: string) => {
  answered.value = new Set([...answered.value, questionId])
}

const answerInQuestionnaire = async (view: QuestionView, value: string) => {
  const exit = await answerRun({ userId: props.userId, runId: view.runId, question: view.id, value })

  if (Exit.isFailure(exit) && failureCode(exit.cause) === 'question_not_open') {
    toast.add({
      title: 'Already settled',
      description: 'That Question was answered elsewhere or took its default, so your answer was not needed.',
      icon: 'i-lucide-info'
    })
    markAnswered(view.id)

    return true
  }

  if (Exit.isFailure(exit)) {
    toast.add({
      title: 'That answer was not taken',
      description: failureMessage(exit.cause),
      color: 'error',
      icon: 'i-lucide-circle-alert'
    })

    return false
  }

  markAnswered(view.id)

  return true
}

const isAnswering = (row: InboxRow, action: InboxRowAction) =>
  answering.value?.row === row.key && answering.value.action === action.name

const answerTitle = (row: InboxRow, action: InboxRowAction) =>
  answering.value === undefined || isAnswering(row, action)
    ? action.recommended
      ? 'Recommended'
      : undefined
    : 'Wait for your other answer to be sent'

/** Answers from the row; once the row leaves, focus moves on to the next one. */
const answer = async (row: InboxRow, action: InboxRowAction) => {
  const chosen = action.answer

  if (chosen === undefined || answering.value !== undefined) return

  answering.value = { row: row.key, action: action.name }

  const next = focusAfterLeaving(keys.value, row.key)

  const exit = await answerRun({
    userId: props.userId,
    runId: row.item.subject.id,
    question: chosen.questionId,
    value: chosen.value
  })

  answering.value = undefined

  if (Exit.isFailure(exit)) {
    toast.add({
      title: `${row.subject} was not answered`,
      description: failureMessage(exit.cause),
      color: 'error',
      icon: 'i-lucide-circle-alert'
    })

    return
  }

  markAnswered(chosen.questionId)
  toast.add({ title: `Answered “${chosen.value}”`, description: 'The Run carries on.', icon: 'i-lucide-check' })
  await nextTick()

  if (next !== undefined && !keys.value.includes(row.key)) rowLink(next)?.focus()
}

/** The row whose snooze date is being picked. */
const pickingSnoozeOf = ref<Target>()

const pickingSnooze = computed({
  get: () => pickingSnoozeOf.value !== undefined,
  set: value => {
    if (!value) pickingSnoozeOf.value = undefined
  }
})

const snoozeItems = (row: InboxRow) =>
  snoozeMenu(
    new Date(),
    until => leave(targetOfRow(row), { kind: 'snooze', until }),
    () => (pickingSnoozeOf.value = targetOfRow(row))
  )

const snoozePicked = (until: string) => {
  const target = pickingSnoozeOf.value

  if (target !== undefined) void leave(target, { kind: 'snooze', until })
}

/** The row whose Snooze menu H opened. */
const snoozing = ref<string>()

const paneSnoozing = ref(false)

const onKey = (event: KeyboardEvent) => {
  if (keyIsTaken(event)) return

  const links = [...(listElement.value?.querySelectorAll<HTMLElement>('[data-row-link]') ?? [])]
  const row = document.activeElement?.closest<HTMLElement>('[data-inbox-row]') ?? undefined
  const openRow = openRowKey.value === undefined ? undefined : rowLink(openRowKey.value)?.closest<HTMLElement>('[data-inbox-row]')
  const focused = row === undefined ? undefined : rows.value.find(listed => listed.key === row.dataset.inboxRow)
  const target = focused === undefined ? (shown.value === undefined ? undefined : targetOfRow(shown.value.row)) : targetOfRow(focused)
  const command = inboxCommandFor(event.key.toLowerCase())

  switch (command) {
    case 'next':
    case 'previous': {
      const current = row ?? openRow ?? undefined
      const index = focusAfter(command, current === undefined ? undefined : links.findIndex(link => current.contains(link)), links.length)

      if (index === undefined) return

      links[index]?.focus()
      break
    }

    case 'open':
      if (focused === undefined || !document.activeElement?.matches('[data-row-link]')) return

      void openItem(focused.key, true)
      break
    case 'close':
      if (openKey.value === undefined) return

      void close()
      break
    case 'done':
      if (target === undefined || props.filter === 'done') return

      void leave(target, { kind: 'done' })
      break
    case 'read':
      if (target === undefined) return

      void toggleRead(target)
      break
    case 'snooze':
      if (target === undefined || props.filter === 'snoozed') return

      if (focused === undefined) paneSnoozing.value = true
      else snoozing.value = focused.key
      break
    case 'undo':
      if (lastUndoable.value === undefined) return

      void undo()
      break
    case 'reply': {
      const composer = pane.value?.querySelector<HTMLElement>('textarea[data-reply-composer], [data-reply-composer] textarea')

      if (composer === null || composer === undefined) return

      composer.focus()
      break
    }

    case 'help':
      emit('help')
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
  <div class="kitman-inbox-split" :class="{ 'is-open': shown, 'is-wide': wide }">
    <section v-show="wide || !shown" class="kitman-inbox-split-list space-y-3" aria-label="Inbox items">
      <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading the Inbox">
        <USkeleton v-for="index in 6" :key="index" class="h-12" />
      </div>
      <UAlert
        v-else-if="view.state === 'failed'"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="The Inbox could not be read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
      />
      <template v-else>
        <UAlert
          v-if="view.state === 'stale'"
          color="warning"
          variant="soft"
          icon="i-lucide-cloud-off"
          title="Showing the Inbox as last read"
          :description="view.message"
          :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
        />
        <div role="status">
          <UEmpty
            v-if="rows.length === 0"
            :title="emptyTitle[filter]"
            :description="filter === 'inbox' ? 'New Questions, reviews and mentions arrive here live.' : undefined"
          >
            <template #leading><CommonKitman class="kitman-empty-dog dream-breath" asleep /></template>
          </UEmpty>
        </div>
        <div v-if="openQuestions.length > 1" class="kitman-inbox-questionnaire-offer">
          <span>{{ openQuestions.length }} Questions are waiting on you.</span>
          <UButton icon="i-lucide-list-checks" :label="`Answer all ${openQuestions.length}`" size="sm" :variant="answerAllVariant" @click="openQuestionnaire" />
        </div>
        <UModal
          v-model:open="questionnaireOpen"
          title="Questions for you"
          description="Answer each in turn; every Run carries on as soon as its Question is answered."
          :fullscreen="!wide"
        >
          <template #body>
            <CommonMainActionGroup own>
              <QuestionsQuestionnaire
                :questions="questionnaire"
                :submit="answerInQuestionnaire"
                autofocus
                @done="finishQuestionnaire"
              />
            </CommonMainActionGroup>
          </template>
        </UModal>
        <ol v-if="rows.length > 0" ref="list" class="kitman-inbox-list">
          <li
            v-for="row in rows"
            :key="row.key"
            class="kitman-inbox-row"
            :class="{ 'is-read': row.unread === 0, 'is-open': row.key === openRowKey, 'has-title': Boolean(row.title) }"
            :data-inbox-row="row.key"
          >
            <div class="kitman-inbox-row-main">
              <span v-if="row.unread > 0" class="kitman-inbox-unread" aria-hidden="true" />
              <UIcon
                :name="inboxOutcomes[row.outcome].icon"
                class="kitman-inbox-outcome"
                :class="`kitman-status-${inboxOutcomes[row.outcome].role}`"
                :data-outcome="row.outcome"
                aria-hidden="true"
              />
              <ULink
                :to="{ query: { ...route.query, item: row.key } }"
                :aria-current="row.key === openRowKey ? 'true' : undefined"
                data-row-link
                @click="onRowClick(row, $event)"
              >
                <span v-if="row.unread > 0" class="sr-only">Unread:</span>
                <span class="sr-only">{{ inboxOutcomes[row.outcome].label }}:</span>
                <span class="kitman-inbox-row-heading">
                  <strong>{{ row.headline }}</strong>
                  <span v-if="row.title" class="kitman-inbox-row-title">{{ row.title }}</span>
                  <span v-if="row.count > 1" class="kitman-inbox-count">
                    {{ row.count }}<span class="sr-only"> updates</span>
                  </span>
                </span>
                <span class="kitman-inbox-meta">{{ row.question?.prompt ?? row.event }}</span>
              </ULink>
            </div>
            <span class="kitman-inbox-meta">
              <span v-if="besidePane && row.title && row.event" class="kitman-inbox-event"
                >{{ row.event }}<span> · </span></span
              >
              <span v-else-if="row.latest.actorName" class="kitman-inbox-actor"
                >{{ row.latest.actorName }}<span> · </span></span
              >
              <CommonTimestamp :at="row.latestAt" :date-only="besidePane" />
            </span>
            <div class="kitman-inbox-controls">
              <template v-for="action in actionsOf(row)" :key="action.name">
                <UButton
                  v-if="action.answer"
                  :label="action.label"
                  :aria-label="action.name"
                  icon="i-lucide-check"
                  :title="answerTitle(row, action)"
                  size="xs"
                  :color="action.recommended ? 'primary' : 'neutral'"
                  :variant="action.recommended ? 'soft' : 'outline'"
                  :loading="isAnswering(row, action)"
                  :disabled="answering !== undefined"
                  @click="answer(row, action)"
                />
                <UButton
                  v-else
                  class="kitman-inbox-opener"
                  :label="action.label"
                  :aria-label="action.name"
                  size="xs"
                  :color="(action.lead ?? row.item.action) === 'runner_offline' ? 'warning' : 'primary'"
                  variant="soft"
                  @click="openItem(action.opens ?? row.key, true)"
                />
              </template>
              <UTooltip :text="row.unread > 0 ? 'Mark read' : 'Mark unread'" :kbds="['u']">
                <UButton
                  :icon="row.unread > 0 ? 'i-lucide-mail-open' : 'i-lucide-mail'"
                  :aria-label="`${row.unread > 0 ? 'Mark read' : 'Mark unread'}: ${row.subject}`"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  @click="toggleRead(targetOfRow(row))"
                />
              </UTooltip>
              <UTooltip v-if="filter === 'snoozed'" text="Unsnooze">
                <UButton
                  icon="i-lucide-alarm-clock-off"
                  :aria-label="`Unsnooze: ${row.subject}`"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  @click="change(targetOfRow(row), { kind: 'unsnooze' })"
                />
              </UTooltip>
              <UDropdownMenu
                v-else
                :open="snoozing === row.key"
                :items="snoozeItems(row)"
                :content="{ onCloseAutoFocus: keepFocusOnLeaving(row.key) }"
                @update:open="open => (snoozing = open ? row.key : undefined)"
              >
                <UTooltip text="Snooze" :kbds="['h']">
                  <UButton
                    icon="i-lucide-alarm-clock"
                    :aria-label="`Snooze: ${row.subject}`"
                    size="xs"
                    color="neutral"
                    variant="ghost"
                  />
                </UTooltip>
              </UDropdownMenu>
              <UTooltip v-if="filter !== 'done'" text="Done" :kbds="['e']">
                <UButton
                  icon="i-lucide-check"
                  :aria-label="`Done: ${row.subject}`"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  @click="leave(targetOfRow(row), { kind: 'done' })"
                />
              </UTooltip>
            </div>
          </li>
        </ol>
      </template>
    </section>
    <section
      v-if="shown"
      ref="pane"
      class="kitman-inbox-pane"
      :aria-label="`Open item: ${shown.row.headline}`"
      tabindex="-1"
    >
      <InboxDetail
        :key="shown.row.key"
        v-model:snooze-open="paneSnoozing"
        :keep-focus="keepFocusOnLeaving(shown.row.key)"
        :workspace-id="workspaceId"
        :user-id="userId"
        :item="shown.item"
        :items="shown.row.items"
        :wide="wide"
        @close="close"
        @answered="markAnswered"
        @done="shown && leave(targetOfRow(shown.row), { kind: 'done' })"
        @snooze="until => shown && leave(targetOfRow(shown.row), { kind: 'snooze', until })"
        @pick-snooze="shown && (pickingSnoozeOf = targetOfRow(shown.row))"
      />
    </section>
    <InboxSnoozeDateModal v-model:open="pickingSnooze" @snooze="snoozePicked" />
  </div>
</template>
