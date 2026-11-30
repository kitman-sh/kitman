<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { keyIsTaken } from '~/composables/use-task-list-keys'

// The Task, with its editor, loads when one is opened, not with the list.
const TaskPage = defineAsyncComponent(() => import('./TaskPage.vue'))

defineProps<{ workspaceId: string }>()

const route = useRoute()

const router = useRouter()

const wide = useWideLayout()

const openKey = useOpenTaskKey()

const list = useTemplateRef<HTMLElement>('list')

const taskPath = (key: string) => `/work/tasks/${encodeURIComponent(key)}`

const open = (task: TeamTask, event: MouseEvent) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return

  event.preventDefault()

  void (wide.value ? router.replace({ query: { ...route.query, task: task.key } }) : router.push(taskPath(task.key)))
}

const close = async () => {
  const key = openKey.value

  if (key === undefined) return

  const { task: _, ...query } = route.query

  await router.replace({ query })

  const link = document.querySelector<HTMLElement>(`[data-task-key="${CSS.escape(key)}"] [data-row-link]`)

  // A row in a closed group cannot take focus, so its group's summary does.
  const target =
    link?.closest('details:not([open])')?.querySelector<HTMLElement>(':scope > summary') ??
    link ??
    list.value?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')

  target?.focus()
}

const onKey = (event: KeyboardEvent) => {
  if (event.key === 'Escape' && !keyIsTaken(event)) void close()
}

onMounted(() => window.addEventListener('keydown', onKey))

onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <div class="kitman-task-split" :class="{ 'kitman-task-split-open': openKey }">
    <div ref="list" class="kitman-task-split-list">
      <CommonMainActionScope :taken="openKey !== undefined">
        <slot :open="open" :open-key="openKey" />
      </CommonMainActionScope>
    </div>
    <aside v-if="openKey" class="kitman-task-split-pane" aria-label="Task">
      <div class="kitman-task-pane-bar">
        <UButton
          :to="taskPath(openKey)"
          icon="i-lucide-maximize-2"
          label="Open full page"
          color="neutral"
          variant="ghost"
          size="sm"
        />
        <CommonShortcutTip text="Close the Task pane" :keys="['escape']">
          <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="sm" aria-label="Close the Task pane" @click="close" />
        </CommonShortcutTip>
      </div>
      <TaskPage :key="openKey" :workspace-id="workspaceId" :route-key="openKey" in-pane />
    </aside>
  </div>
</template>
