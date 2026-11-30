<script setup lang="ts">
import type { TaskAgent } from '@kitman/core'
import { cannotStartWords } from '@kitman/core/start-needs'
import { waitingOnWords } from '@kitman/core/waiting-on'
import type { TeamTaskBoard } from '@kitman-sh/sdk/effect'
import { laneLabel, laneName, moveTargets, type BoardMove } from '~/utils/task-board'
import TaskAgentChip from './TaskAgentChip.vue'
import TaskDeliveryChips from './TaskDeliveryChips.vue'
import TaskLabelChips from './TaskLabelChips.vue'
import TaskPriorityIcon from './TaskPriorityIcon.vue'
import TaskStateIcon from './TaskStateIcon.vue'

const props = defineProps<{
  board: TeamTaskBoard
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

/** Focus follows a card moved from its Move to menu. */
let following: { readonly taskId: string; readonly button?: HTMLElement } | undefined

const moveItems = (taskId: string) =>
  moveTargets(props.board, taskId).map(target => ({
    label: target.label,
    ...(target.pickup ? { icon: 'i-lucide-bot' } : undefined),
    onSelect: () => {
      following = { taskId }
      emit('move', { taskId, toStateId: target.stateId })
    }
  }))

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

    if (button === null || button === undefined) return

    following = { taskId: following.taskId, button }
    button.focus()
  },
  { flush: 'post' }
)
</script>

<template>
  <div ref="root" class="kitman-task-board" role="list" aria-label="Board">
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
      <h2 :id="`column-${column.state.id}`" class="kitman-task-board-heading">
        <TaskStateIcon :state="column.state" />
        <span>{{ laneLabel(column.state) }}</span>
        <span class="text-muted" aria-hidden="true">{{ column.items.length }}{{ column.nextCursor ? '+' : '' }}</span>
        <span
          v-if="column.state.agentPickup"
          class="kitman-task-board-pickup"
          :title="`Moving a Task here starts its Type's default Loop${column.state.name === laneLabel(column.state) ? '' : ` (${column.state.name})`}`"
        >
          <UIcon name="i-lucide-bot" class="size-3.5" aria-hidden="true" />
          Agents
        </span>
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
          </div>
          <UDropdownMenu :items="moveItems(task.id)" :content="{ align: 'start', onCloseAutoFocus: keepFocusOnMoving }">
            <UButton
              data-move-to
              icon="i-lucide-move-right"
              label="Move to…"
              size="xs"
              color="neutral"
              variant="ghost"
              class="self-start"
              :aria-label="`Move ${task.key} to…`"
            />
          </UDropdownMenu>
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
</template>
