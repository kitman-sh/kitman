<script setup lang="ts">
import type { TaskAgent } from '@kitman/core'
import { cannotStartWords } from '@kitman/core/start-needs'
import { waitingOnWords } from '@kitman/core/waiting-on'
import type { TeamTask, TeamTaskBoard } from '@kitman-sh/sdk/effect'
import { laneLabel, laneName, moveTargets, type BoardMove } from '~/utils/task-board'
import TaskAgentChip from './TaskAgentChip.vue'
import TaskDeliveryChips from './TaskDeliveryChips.vue'
import TaskLabelChips from './TaskLabelChips.vue'
import TaskPriorityIcon from './TaskPriorityIcon.vue'
import TaskStateIcon from './TaskStateIcon.vue'

const props = defineProps<{
  board: TeamTaskBoard
  /** States the board's filter hides, still offered as places to move a card. */
  offBoard?: readonly TeamTask['state'][]
  loadingStateId?: string
  agentOf?: (taskId: string) => TaskAgent | undefined
  nameOf?: (userId: string) => string | undefined
}>()

const emit = defineEmits<{ move: [move: BoardMove]; more: [stateId: string] }>()

const dragged = ref<string>()

const over = ref<{ readonly stateId: string; readonly index: number }>()

/** Where among the column's other cards the pointer is. */
const dropIndex = (event: DragEvent) =>
  event.currentTarget instanceof HTMLElement
    ? [...event.currentTarget.querySelectorAll<HTMLElement>('[data-board-card]')]
    .filter(card => card.dataset.boardCard !== dragged.value)
    .filter(card => {
      const box = card.getBoundingClientRect()

      return event.clientY > box.top + box.height / 2
    }).length
    : 0

const onDragStart = (event: DragEvent, taskId: string) => {
  dragged.value = taskId

  if (event.dataTransfer === null) return

  event.dataTransfer.setData('text/plain', taskId)
  event.dataTransfer.effectAllowed = 'move'
}

const onDragOver = (event: DragEvent, stateId: string) => {
  if (dragged.value === undefined) return

  event.preventDefault()
  over.value = { stateId, index: dropIndex(event) }
}

const onDrop = (event: DragEvent, stateId: string) => {
  const taskId = dragged.value

  if (taskId === undefined) return

  event.preventDefault()
  emit('move', { taskId, toStateId: stateId, toIndex: dropIndex(event) })
  onDragEnd()
}

const onDragEnd = () => {
  dragged.value = undefined
  over.value = undefined
}

const root = useTemplateRef<HTMLElement>('root')

const scrollable = ref({ back: false, on: false })

const measureScroll = () => {
  const lanes = root.value

  if (lanes === null) return

  scrollable.value = {
    back: lanes.scrollLeft > 1,
    on: lanes.scrollLeft + lanes.clientWidth < lanes.scrollWidth - 1
  }
}

const motion = usePreferredReducedMotion()

const scrollLanes = (direction: -1 | 1) =>
  root.value?.scrollBy({
    left: direction * root.value.clientWidth * 0.8,
    behavior: motion.value === 'reduce' ? 'auto' : 'smooth'
  })

useResizeObserver(root, measureScroll)

watch(() => props.board.columns.length, measureScroll, { flush: 'post' })

/** Focus follows a card moved from its Move to menu, or goes to its neighbour once it leaves the board. */
let following:
  | { readonly taskId: string; readonly from?: { readonly stateId: string; readonly index: number }; readonly button?: HTMLElement }
  | undefined

const placeOf = (taskId: string) =>
  props.board.columns.flatMap(column => {
    const index = column.items.findIndex(task => task.id === taskId)

    return index === -1 ? [] : [{ stateId: column.state.id, index }]
  })[0]

/** The card that took the moved card's place, else the one above it, else its lane's heading. */
const focusNeighbour = (from: { readonly stateId: string; readonly index: number }) => {
  const column = props.board.columns.find(candidate => candidate.state.id === from.stateId)
  const neighbour = column?.items[Math.min(from.index, column.items.length - 1)]

  const target = neighbour
    ? root.value?.querySelector<HTMLElement>(`[data-board-card="${CSS.escape(neighbour.id)}"] [data-move-to]`)
    : root.value?.querySelector<HTMLElement>(`#${CSS.escape(`column-${from.stateId}`)}`)

  target?.focus()
}

/** The lanes on show, then those the filter hides, as separate groups. */
const moveItems = (taskId: string) => {
  const targets = moveTargets(props.board, taskId, props.offBoard)

  const item = (target: (typeof targets)[number]) => ({
    label: target.label,
    ...(target.pickup ? { icon: 'i-lucide-bot' } : undefined),
    onSelect: () => {
      following = { taskId, from: placeOf(taskId) }
      emit('move', { taskId, toStateId: target.stateId })
    }
  })

  return [targets.filter(target => !('hidden' in target)), targets.filter(target => 'hidden' in target)].flatMap(
    group => (group.length === 0 ? [] : [group.map(item)])
  )
}

const keepFocusOnMoving = (event: Event) => {
  if (following !== undefined && following.button === undefined) event.preventDefault()
}

watch(
  () => props.board,
  () => {
    if (following === undefined || following.button?.isConnected === true) return

    if (following.button !== undefined && document.activeElement !== document.body) {
      following = undefined

      return
    }

    const button = root.value?.querySelector<HTMLElement>(
      `[data-board-card="${CSS.escape(following.taskId)}"] [data-move-to]`
    )

    if (button === null || button === undefined) {
      if (placeOf(following.taskId) !== undefined) return

      const { from } = following

      following = undefined

      if (from !== undefined) focusNeighbour(from)

      return
    }

    following = { taskId: following.taskId, button }
    button.focus()
  },
  { flush: 'post' }
)
</script>

<template>
  <div class="kitman-task-board-frame" :data-scroll-back="scrollable.back || undefined" :data-scroll-on="scrollable.on || undefined">
    <UButton
      v-if="scrollable.back"
      icon="i-lucide-chevron-left"
      size="sm"
      color="neutral"
      variant="outline"
      class="kitman-task-board-scroll kitman-task-board-scroll-back"
      aria-label="Scroll the board left"
      @click="scrollLanes(-1)"
    />
    <UButton
      v-if="scrollable.on"
      icon="i-lucide-chevron-right"
      size="sm"
      color="neutral"
      variant="outline"
      class="kitman-task-board-scroll kitman-task-board-scroll-on"
      aria-label="Scroll the board right"
      @click="scrollLanes(1)"
    />
    <div ref="root" class="kitman-task-board" role="list" aria-label="Board" @scroll.passive="measureScroll">
      <section
        v-for="column in board.columns"
        :key="column.state.id"
        class="kitman-task-board-column"
        :class="{ 'kitman-task-board-over': over?.stateId === column.state.id }"
        role="listitem"
        :aria-labelledby="`column-${column.state.id}`"
        :data-pickup="column.state.agentPickup || undefined"
        @dragover="onDragOver($event, column.state.id)"
        @dragleave.self="over = undefined"
        @drop="onDrop($event, column.state.id)"
      >
        <h2 :id="`column-${column.state.id}`" class="kitman-task-board-heading" tabindex="-1">
          <TaskStateIcon :state="column.state" />
          <span
            class="kitman-task-board-lane-name"
            :title="
              column.state.agentPickup
                ? `Moving a Task here starts its Type's default Loop${column.state.name === laneLabel(column.state) ? '' : ` (${column.state.name})`}`
                : undefined
            "
          >{{ laneLabel(column.state) }}</span>
          <span class="text-muted" aria-hidden="true">{{ column.items.length }}{{ column.nextCursor ? '+' : '' }}</span>
        </h2>
        <ol class="kitman-task-board-cards" :aria-label="laneName(column)">
          <li
            v-for="task in column.items"
            :key="task.id"
            :data-board-card="task.id"
            class="kitman-task-board-card"
            :class="{ 'opacity-50': dragged === task.id }"
            draggable="true"
            @dragstart="onDragStart($event, task.id)"
            @dragend="onDragEnd"
          >
            <NuxtLink
              :to="`/work/tasks/${encodeURIComponent(task.key)}`"
              class="kitman-task-board-card-link"
              draggable="false"
            >
              <span class="kitman-task-board-card-top">
                <span class="kitman-task-key">{{ task.key }}</span>
                <TaskPriorityIcon :priority="task.priority" />
              </span>
              <span class="break-words font-medium">{{ task.title }}</span>
            </NuxtLink>
            <span v-if="task.waitingOn" class="kitman-label-chip">
              <UIcon name="i-lucide-hourglass" class="size-3" aria-hidden="true" />
              Waiting on {{ waitingOnWords(task.waitingOn) }}
            </span>
            <span v-if="task.cannotStart" class="kitman-label-chip">
              <UIcon name="i-lucide-circle-alert" class="size-3" aria-hidden="true" />
              Agents cannot start it: {{ cannotStartWords(task.cannotStart) }}
            </span>
            <TaskDeliveryChips v-if="task.delivery" :delivery="task.delivery" />
            <TaskLabelChips v-if="task.labels.length > 0" :labels="task.labels" />
            <div class="kitman-task-board-card-foot">
              <span class="kitman-label-chip">
                <span class="kitman-label-dot" :style="{ background: task.type.color }" />
                {{ task.type.name }}
              </span>
              <TaskAgentChip :task-key="task.key" :agent="agentOf?.(task.id)" />
              <UAvatar
                v-if="task.assigneeId"
                :alt="nameOf?.(task.assigneeId) ?? 'Someone'"
                size="2xs"
                class="ms-auto"
                :aria-label="`Assigned to ${nameOf?.(task.assigneeId) ?? 'someone'}`"
                role="img"
              />
              <UDropdownMenu :items="moveItems(task.id)" :content="{ align: 'end', onCloseAutoFocus: keepFocusOnMoving }">
                <UButton
                  data-move-to
                  icon="i-lucide-move-right"
                  size="xs"
                  color="neutral"
                  variant="ghost"
                  class="kitman-task-board-move"
                  :aria-label="`Move ${task.key} to…`"
                  :title="`Move ${task.key} to…`"
                />
              </UDropdownMenu>
            </div>
          </li>
        </ol>
        <p v-if="column.items.length === 0" class="px-2 py-4 text-center text-sm text-muted">No Tasks</p>
        <UButton
          v-if="column.nextCursor"
          label="Show more"
          size="xs"
          color="neutral"
          variant="ghost"
          block
          :loading="loadingStateId === column.state.id"
          :aria-label="`Show more in ${column.state.name}`"
          @click="emit('more', column.state.id)"
        />
      </section>
    </div>
    <div
      v-if="dragged !== undefined && offBoard !== undefined && offBoard.length > 0"
      class="kitman-task-board-offboard"
      role="group"
      aria-label="States this view hides"
    >
      <span class="text-muted">Hidden by the filter:</span>
      <div
        v-for="state in offBoard"
        :key="state.id"
        class="kitman-task-board-offboard-target"
        :class="{ 'kitman-task-board-over': over?.stateId === state.id }"
        :data-off-board="state.id"
        @dragover="onDragOver($event, state.id)"
        @dragleave.self="over = undefined"
        @drop="onDrop($event, state.id)"
      >
        <TaskStateIcon :state="state" />
        {{ laneLabel(state) }}
      </div>
    </div>
  </div>
</template>
