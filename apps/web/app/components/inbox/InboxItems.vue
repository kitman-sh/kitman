<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { InboxFilter, InboxItem } from '@kitman/core'
import * as Exit from 'effect/Exit'
import { answerRunAtom, changeInboxAtom, inboxAtom, inboxQuestionsAtom, type InboxChange } from '~/utils/inbox-atoms'
import {
  focusAfterLeaving,
  inboxCommandFor,
  inboxHeadline,
  inboxRows,
  inboxTask,
  snoozePresets,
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
  rows.value.flatMap(row => {
    const shown = row.question === undefined ? undefined : runsAsking.value?.get(row.item.subject.id)

    if (shown === undefined) return []

    const task = inboxTask(row.item)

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

const change = (item: InboxItem, inboxChange: InboxChange) =>
  write({ workspaceId: props.workspaceId, userId: props.userId, subject: item.subject, change: inboxChange }).then(
    exit => {
      if (Exit.isFailure(exit))
        toast.add({
          title: `${inboxHeadline(item)} was not changed`,
          description: failureMessage(exit.cause),
          color: 'error',
          icon: 'i-lucide-circle-alert'
        })

      return Exit.isSuccess(exit)
    }
  )

const toggleRead = (item: InboxItem) => change(item, { kind: item.unread > 0 ? 'read' : 'unread' })

const route = useRoute()

const router = useRouter()

const wide = useWideLayout()

const openKey = computed(() => normalizeRouteQuery(route.query).item)

/** The open item as last listed, so the pane stays put while the list is read again. */
const shown = ref<InboxItem>()

watch(
  [openKey, rows],
  ([key, listed]) => {
    const kept = shown.value !== undefined && subjectKey(shown.value.subject) === key ? shown.value : undefined

    shown.value = key === undefined ? undefined : (listed.find(row => row.key === key)?.item ?? kept)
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

const onRowClick = (item: InboxItem, event: MouseEvent) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return

  event.preventDefault()
  void openItem(subjectKey(item.subject))
}

const close = async () => {
  const key = openKey.value

  if (key === undefined) return

  const { item: _, ...query } = route.query

  await router.replace({ query })
  await nextTick()
  rowLink(key)?.focus()
}

/** Opening an item reads it. */
let markedRead: string | undefined

watch(shown, item => {
  const key = item === undefined ? undefined : subjectKey(item.subject)

  if (item !== undefined && key !== markedRead && item.unread > 0) void change(item, { kind: 'read' })

  markedRead = key
})

/** The row to focus once the list shows it. */
const focusPending = ref<string>()

/** When the open item leaves the list, the next one opens in its place. */
watch(keys, async (now, before) => {
  const key = openKey.value

  if (key !== undefined && before.includes(key) && !now.includes(key)) {
    const next = focusAfterLeaving(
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

const lastUndoable = ref<{ readonly item: InboxItem; readonly change: InboxChange }>()

const undo = async () => {
  const last = lastUndoable.value
  const inverse = last === undefined ? undefined : undoOf(last.change)

  if (last === undefined || inverse === undefined) return

  lastUndoable.value = undefined
  leaving.value = undefined
  focusPending.value = subjectKey(last.item.subject)

  if (!(await change(last.item, inverse))) focusPending.value = undefined
}

/** Done or snooze: focus moves on to the next item, and Z takes it back. */
const leave = async (item: InboxItem, inboxChange: InboxChange) => {
  const key = subjectKey(item.subject)
  const next = focusAfterLeaving(keys.value, key)

  leaving.value = next === undefined ? { key } : { key, next }

  if (next !== undefined) rowLink(next)?.focus()

  if (!(await change(item, inboxChange))) {
    leaving.value = undefined

    return
  }

  lastUndoable.value = { item, change: inboxChange }
  toast.add({
    title: `${inboxHeadline(item)} ${inboxChange.kind === 'done' ? 'marked done' : 'snoozed'}`,
    icon: inboxChange.kind === 'done' ? 'i-lucide-check' : 'i-lucide-alarm-clock',
    actions: [{ label: 'Undo (Z)', color: 'neutral', variant: 'outline', onClick: () => void undo() }]
  })
}

const answerRun = useAtomSet(() => answerRunAtom, { mode: 'promiseExit' })

const answering = ref<string>()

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

/** Answers from the row; once the row leaves, focus moves on to the next one. */
const answer = async (row: InboxRow, action: InboxRowAction) => {
  const chosen = action.answer

  if (chosen === undefined || answering.value !== undefined) return

  answering.value = row.key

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

const snoozeItems = (item: InboxItem) => [
  snoozePresets(new Date()).map(preset => ({
    label: preset.label,
    onSelect: () => leave(item, { kind: 'snooze', until: preset.until.toISOString() })
  }))
]

/** The row whose Snooze menu H opened. */
const snoozing = ref<string>()

const paneSnoozing = ref(false)

const onKey = (event: KeyboardEvent) => {
  if (keyIsTaken(event)) return

  const links = [...(listElement.value?.querySelectorAll<HTMLElement>('[data-row-link]') ?? [])]
  const row = document.activeElement?.closest<HTMLElement>('[data-inbox-row]') ?? undefined
  const openRow = openKey.value === undefined ? undefined : rowLink(openKey.value)?.closest<HTMLElement>('[data-inbox-row]')
  const focused = row === undefined ? undefined : items.value.find(item => subjectKey(item.subject) === row.dataset.inboxRow)
  const target = focused ?? shown.value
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

      void openItem(subjectKey(focused.subject), true)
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
      else snoozing.value = subjectKey(focused.subject)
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
            icon="i-lucide-inbox"
            :title="emptyTitle[filter]"
            :description="filter === 'inbox' ? 'New Questions, reviews and mentions arrive here live.' : undefined"
          />
        </div>
        <div v-if="openQuestions.length > 1" class="kitman-inbox-questionnaire-offer">
          <span>{{ openQuestions.length }} Questions are waiting on you.</span>
          <UButton icon="i-lucide-list-checks" :label="`Answer all ${openQuestions.length}`" size="sm" @click="openQuestionnaire" />
        </div>
        <UModal
          v-model:open="questionnaireOpen"
          title="Questions for you"
          description="Answer each in turn; every Run carries on as soon as its Question is answered."
          :fullscreen="!wide"
        >
          <template #body>
            <QuestionsQuestionnaire
              :questions="questionnaire"
              :submit="answerInQuestionnaire"
              autofocus
              @done="finishQuestionnaire"
            />
          </template>
        </UModal>
        <ol v-if="rows.length > 0" ref="list" class="kitman-inbox-list">
          <li
            v-for="row in rows"
            :key="row.key"
            class="kitman-inbox-row"
            :class="{ 'is-read': row.item.unread === 0, 'is-open': row.key === openKey }"
            :data-inbox-row="row.key"
          >
            <div class="kitman-inbox-row-main">
              <span v-if="row.item.unread > 0" class="kitman-inbox-unread" aria-hidden="true" />
              <ULink
                :to="{ query: { ...route.query, item: row.key } }"
                :aria-current="row.key === openKey ? 'true' : undefined"
                data-row-link
                @click="onRowClick(row.item, $event)"
              >
                <span v-if="row.item.unread > 0" class="sr-only">Unread:</span>
                <strong>{{ inboxHeadline(row.item) }}</strong>
                <span class="kitman-inbox-meta">{{ row.question?.prompt ?? row.item.notifications[0]?.body }}</span>
              </ULink>
            </div>
            <span class="kitman-inbox-meta">
              <template v-if="row.item.notifications[0]?.actorName">{{ row.item.notifications[0]?.actorName }} · </template>
              <CommonTimestamp :at="row.item.latestAt" />
            </span>
            <div class="kitman-inbox-controls">
              <template v-for="action in row.actions" :key="action.name">
                <UButton
                  v-if="action.answer"
                  :label="action.label"
                  :aria-label="action.name"
                  :icon="action.recommended ? 'i-lucide-sparkles' : undefined"
                  :title="action.recommended ? 'Recommended' : undefined"
                  size="xs"
                  :color="action.recommended ? 'primary' : 'neutral'"
                  :variant="action.recommended ? 'soft' : 'outline'"
                  :loading="answering === row.key"
                  :disabled="answering !== undefined"
                  @click="answer(row, action)"
                />
                <UButton
                  v-else
                  :label="action.label"
                  :aria-label="action.name"
                  size="xs"
                  :color="row.item.action === 'runner_offline' ? 'warning' : 'primary'"
                  :variant="row.item.action === 'runner_offline' ? 'soft' : 'solid'"
                  @click="openItem(row.key, true)"
                />
              </template>
              <UButton
                :icon="row.item.unread > 0 ? 'i-lucide-mail-open' : 'i-lucide-mail'"
                :aria-label="`${row.item.unread > 0 ? 'Mark read' : 'Mark unread'}: ${row.subject}`"
                :title="row.item.unread > 0 ? 'Mark read (U)' : 'Mark unread (U)'"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="toggleRead(row.item)"
              />
              <UButton
                v-if="filter === 'snoozed'"
                icon="i-lucide-alarm-clock-off"
                :aria-label="`Unsnooze: ${row.subject}`"
                title="Unsnooze"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="change(row.item, { kind: 'unsnooze' })"
              />
              <UDropdownMenu
                v-else
                :open="snoozing === row.key"
                :items="snoozeItems(row.item)"
                :content="{ onCloseAutoFocus: keepFocusOnLeaving(row.key) }"
                @update:open="open => (snoozing = open ? row.key : undefined)"
              >
                <UButton
                  icon="i-lucide-alarm-clock"
                  :aria-label="`Snooze: ${row.subject}`"
                  title="Snooze (H)"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                />
              </UDropdownMenu>
              <UButton
                v-if="filter !== 'done'"
                icon="i-lucide-check"
                :aria-label="`Done: ${row.subject}`"
                title="Done (E)"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="leave(row.item, { kind: 'done' })"
              />
            </div>
          </li>
        </ol>
      </template>
    </section>
    <section
      v-if="shown"
      ref="pane"
      class="kitman-inbox-pane"
      :aria-label="`Open item: ${inboxHeadline(shown)}`"
      tabindex="-1"
    >
      <InboxDetail
        :key="subjectKey(shown.subject)"
        v-model:snooze-open="paneSnoozing"
        :keep-focus="keepFocusOnLeaving(subjectKey(shown.subject))"
        :workspace-id="workspaceId"
        :user-id="userId"
        :item="shown"
        :wide="wide"
        @close="close"
        @answered="markAnswered"
        @done="shown && leave(shown, { kind: 'done' })"
        @snooze="until => shown && leave(shown, { kind: 'snooze', until })"
      />
    </section>
  </div>
</template>
