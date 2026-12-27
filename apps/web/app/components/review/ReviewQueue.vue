<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { ReviewQueueItem } from '@kitman/core'
import { keyIsTaken } from '~/composables/use-task-list-keys'
import { useRunScopeLive } from '~/composables/use-run-live-refresh'
import { reviewQueueAtom } from '~/utils/inbox-atoms'
import { focusAfterLeaving } from '~/utils/inbox-view'
import { readInTurn, readValue, readView } from '~/utils/kitman-atoms'
import { isReviewQueueChange, queueOrder, reviewActions, reviewCommandFor } from '~/utils/review-queue'
import { focusAfter } from '~/utils/task-list-keys'
import ReviewQueuePane from './ReviewQueuePane.vue'

const props = defineProps<{ workspaceId: string; userId: string }>()

const emit = defineEmits<{ help: [] }>()

const kindLabels: Record<ReviewQueueItem['kind'], string> = {
  change_request: 'ChangeRequest',
  plan: 'Plan',
  question: 'Question',
  memory: 'Memory'
}

const queue = useAtomValue(() => reviewQueueAtom(props.workspaceId)(props.userId))

const view = computed(() => readView(queue.value))

const registry = injectRegistry()

const refresh = () => void readInTurn(registry, reviewQueueAtom(props.workspaceId)(props.userId))

useRunScopeLive({
  workspaceId: toRef(() => props.workspaceId),
  teamId: ref(undefined),
  changed: isReviewQueueChange,
  refresh
})

/** Skipped this visit, in the order they were skipped. */
const skipped = ref<readonly string[]>([])

const items = computed(() => {
  const listed = readValue(view.value)?.items ?? []
  const byKey = new Map(listed.map(item => [item.key, item]))

  return queueOrder(
    listed.map(item => item.key),
    skipped.value
  ).flatMap(key => byKey.get(key) ?? [])
})

const keys = computed(() => items.value.map(item => item.key))

const selectedKey = ref<string>()

const selected = computed(() => items.value.find(item => item.key === selectedKey.value))

const wide = useWideLayout()

/** On a narrow screen, whether the selected item is shown in place of the queue. */
const opened = ref(false)

const shownInPane = computed(() => selected.value !== undefined && (wide.value || opened.value))

/** The first item is shown at once; one resolved anywhere hands its place to the next. */
watch(
  keys,
  (now, before = []) => {
    const key = selectedKey.value

    if (key !== undefined && now.includes(key)) return

    selectedKey.value =
      key === undefined
        ? now[0]
        : focusAfterLeaving(
            before.filter(candidate => candidate === key || now.includes(candidate)),
            key
          )

    if (selectedKey.value === undefined) opened.value = false
  },
  { immediate: true }
)

const list = useTemplateRef<HTMLElement>('list')

const pane = useTemplateRef<InstanceType<typeof ReviewQueuePane>>('pane')

const show = async (key: string | undefined) => {
  if (key === undefined) return

  selectedKey.value = key
  await nextTick()
  list.value?.querySelector<HTMLElement>(`[data-queue-row="${CSS.escape(key)}"]`)?.focus()
}

const openInPlace = (key: string) => {
  selectedKey.value = key
  opened.value = true
}

const backToQueue = () => {
  opened.value = false

  return show(selectedKey.value)
}

const move = (command: 'next' | 'previous') => {
  const index = selectedKey.value === undefined ? undefined : keys.value.indexOf(selectedKey.value)
  const next = focusAfter(command, index === -1 ? undefined : index, keys.value.length)

  return show(next === undefined ? undefined : keys.value[next])
}

const skip = () => {
  const key = selectedKey.value

  if (key === undefined) return

  const next = focusAfterLeaving(keys.value, key)

  skipped.value = [...skipped.value.filter(candidate => candidate !== key), key]

  return show(next === key ? keys.value[0] : next)
}

const open = (item: ReviewQueueItem) => {
  const { to, external } = reviewActions(item).open

  return navigateTo(to, external ? { external: true, open: { target: '_blank' } } : undefined)
}

const onKey = (event: KeyboardEvent) => {
  if (keyIsTaken(event)) return

  const item = selected.value

  switch (reviewCommandFor(event.key.toLowerCase())) {
    case 'next':
      void move('next')
      break
    case 'previous':
      void move('previous')
      break
    case 'approve':
      if (!shownInPane.value) return
      pane.value?.approve()
      break
    case 'changes':
      if (!shownInPane.value) return
      pane.value?.requestChanges()
      break
    case 'open':
      // Enter on another control, such as an answer, is that control's own.
      if (item === undefined || (event.key === 'Enter' && document.activeElement?.closest('[data-queue-row]') === null))
        return

      if (event.key === 'Enter' && !shownInPane.value) openInPlace(item.key)
      else void open(item)
      break
    case 'skip':
      void skip()
      break
    case 'close':
      if (!wide.value && opened.value) void backToQueue()
      else if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      break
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
  <div class="kitman-inbox-split" :class="{ 'is-open': shownInPane, 'is-wide': wide }">
    <section v-show="wide || !opened" class="kitman-inbox-split-list space-y-3" aria-label="Review queue">
      <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading the review queue">
        <USkeleton v-for="index in 6" :key="index" class="h-12" />
      </div>
      <UAlert
        v-else-if="view.state === 'failed'"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="The review queue could not be read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
      />
      <template v-else>
        <UAlert
          v-if="view.state === 'stale'"
          color="warning"
          variant="soft"
          icon="i-lucide-cloud-off"
          title="Showing the queue as last read"
          :description="view.message"
          :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
        />
        <div role="status">
          <UEmpty
            v-if="items.length === 0"
            title="Nothing is waiting on you."
            description="ChangeRequests to approve, plans, Questions and proposed Memory arrive here live."
          >
            <template #leading><CommonKitman class="kitman-empty-dog dream-breath" asleep /></template>
          </UEmpty>
          <p v-else class="sr-only">{{ items.length }} waiting on you</p>
        </div>
        <ol v-if="items.length > 0" ref="list" class="kitman-inbox-list">
          <li
            v-for="item in items"
            :key="item.key"
            class="kitman-inbox-row"
            :class="{ 'is-open': item.key === selectedKey }"
          >
            <button
              type="button"
              class="kitman-inbox-row-main w-full text-start"
              :data-queue-row="item.key"
              :aria-current="item.key === selectedKey ? 'true' : undefined"
              @click="wide ? show(item.key) : openInPlace(item.key)"
            >
              <UBadge :label="kindLabels[item.kind]" color="neutral" variant="subtle" size="sm" />
              <span class="min-w-0">
                <strong class="line-clamp-1">{{ item.title }}</strong>
                <span class="kitman-inbox-meta">
                  {{ item.task ? `${item.task.key} ${item.task.title}` : 'No Task' }}
                  · {{ item.run ? `${item.run.loopTitle} Run` : 'No Run' }}
                  · {{ item.askedBy.name }}<template v-if="item.askedBy.onBehalfOf"> for {{ item.askedBy.onBehalfOf }}</template>
                </span>
              </span>
            </button>
            <span class="kitman-inbox-meta">
              <CommonTimestamp :at="item.askedAt" />
              <span v-if="skipped.includes(item.key)"> · skipped</span>
            </span>
          </li>
        </ol>
      </template>
    </section>
    <section v-if="selected && shownInPane" class="kitman-inbox-pane" :aria-label="`Shown item: ${selected.title}`" tabindex="-1">
      <CommonShortcutTip v-if="!wide" text="Back to the queue" :keys="['escape']">
        <UButton
          icon="i-lucide-arrow-left"
          label="Back to the queue"
          color="neutral"
          variant="ghost"
          size="sm"
          class="mb-2"
          @click="backToQueue"
        />
      </CommonShortcutTip>
      <ReviewQueuePane
        ref="pane"
        :key="selected.key"
        :item="selected"
        :workspace-id="workspaceId"
        :user-id="userId"
        @resolved="refresh"
        @skip="skip"
      />
    </section>
  </div>
</template>
