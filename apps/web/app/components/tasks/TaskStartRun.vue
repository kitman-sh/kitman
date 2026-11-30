<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { keyIsTaken } from '~/composables/use-task-list-keys'
import { readValue, readView } from '~/utils/kitman-atoms'
import { taskLoopsAtom } from '~/utils/task-atoms'
import { startRunMain } from '~/utils/task-runs'
import TaskLaunchDialog from './TaskLaunchDialog.vue'
import TaskLoopMenu from './TaskLoopMenu.vue'

/** Without `shortcut`, R is left to another Start run on the page; with `column`, the Loop menu opens over that column only. */
const props = withDefaults(
  defineProps<{ workspaceId: string; task: TeamTask; shortcut?: boolean; column?: HTMLElement | null }>(),
  { shortcut: true, column: null }
)

const { start, finish, starting, ask } = useTaskRunStart(() => props.workspaceId)

const menuOpen = ref(false)

const chevron = useTemplateRef<{ $el: HTMLElement }>('chevron')

/** The chevron's row, ending at the column's right edge, so the menu leaves what is beside the column in view. */
const menuReference = computed(() => {
  const column = props.column

  if (!column) return undefined

  return {
    contextElement: column,
    getBoundingClientRect: () => {
      const area = column.getBoundingClientRect()
      const button = chevron.value?.$el.getBoundingClientRect() ?? area
      const right = Math.min(area.right, button.right)

      return new DOMRect(area.left, button.top, right - area.left, button.height)
    }
  }
})

const main = computed(() => startRunMain(props.task.type))

const variant = useMainActionVariant()

const mainLoop = computed(() => (main.value.kind === 'start' ? main.value.loop : undefined))

const loops = useAtomValue(() => taskLoopsAtom(props.workspaceId)(props.task.team.id))

const mainTitle = computed(
  () => readValue(readView(loops.value))?.items.find(loop => loop.id === mainLoop.value)?.title ?? mainLoop.value
)

const startMain = async () => {
  if (main.value.kind === 'choose' || (await start(props.task)) === 'choose') menuOpen.value = true
}

const dialogOpen = computed({
  get: () => ask.value !== undefined,
  set: value => {
    if (!value) ask.value = undefined
  }
})

/** R opens the menu, unless a list row has focus: R is then that row's. */
const onKey = (event: KeyboardEvent) => {
  if (!props.shortcut || event.key.toLowerCase() !== 'r' || keyIsTaken(event)) return

  if (document.activeElement?.closest('[data-task-row]')) return

  event.preventDefault()
  menuOpen.value = true
}

onMounted(() => window.addEventListener('keydown', onKey))

onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <UFieldGroup>
    <UButton
      icon="i-lucide-play"
      size="sm"
      :variant="variant"
      :loading="starting !== undefined && starting === mainLoop"
      :disabled="starting !== undefined"
      :title="starting !== undefined && starting !== mainLoop ? 'Wait for the other Run to start' : undefined"
      :aria-label="
        mainLoop === undefined
          ? `Start run: choose a Loop for ${task.key}`
          : `Start run: ${mainTitle} for ${task.key}`
      "
      @click="startMain"
    >
      Start run
    </UButton>
    <TaskLoopMenu
      v-model:open="menuOpen"
      :workspace-id="workspaceId"
      :task="task"
      :leave-out="mainLoop ?? ''"
      :reference="menuReference"
      @choose="loop => start(task, loop)"
    >
      <CommonShortcutTip text="Start another Loop" :keys="shortcut ? ['r'] : []">
        <UButton
          ref="chevron"
          icon="i-lucide-chevron-down"
          size="sm"
          variant="soft"
          :loading="starting !== undefined && starting !== mainLoop"
          :disabled="starting !== undefined"
          :title="starting !== undefined && starting === mainLoop ? 'Wait for the Run to start' : undefined"
          aria-label="Start another Loop"
        />
      </CommonShortcutTip>
    </TaskLoopMenu>
  </UFieldGroup>
  <TaskLaunchDialog
    v-if="ask"
    v-model:open="dialogOpen"
    :workspace-id="workspaceId"
    :ask="ask"
    :send="finish"
  />
</template>
