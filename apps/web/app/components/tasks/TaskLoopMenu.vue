<script setup lang="ts">
import { AsyncResult, Atom, injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { ProgramLoopList } from '@kitman/core'
import type { PopoverProps } from '@nuxt/ui'
import type { KitmanClientError, TeamTask } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import { loopOption } from '~/utils/new-run'
import { taskLoopsAtom } from '~/utils/task-atoms'
import { otherLoops } from '~/utils/task-runs'

/** `leaveOut` is the Loop a split button's main action already starts; `movable` offers Move to Team; `reference` places the menu instead of its button. */
const props = defineProps<{
  workspaceId: string
  task: TeamTask
  leaveOut?: string
  movable?: boolean
  reference?: PopoverProps['reference']
}>()

const emit = defineEmits<{ choose: [loop: string]; move: [] }>()

const open = defineModel<boolean>('open', { default: false })

const closed = Atom.make(AsyncResult.initial<ProgramLoopList, KitmanClientError>(true))

/** Read only while open: every Task row has this menu, and most are never opened. */
const loops = useAtomValue(() => (open.value ? taskLoopsAtom(props.workspaceId)(props.task.team.id) : closed))

const view = computed(() => readView(loops.value))

const registry = injectRegistry()

const reload = () => registry.refresh(taskLoopsAtom(props.workspaceId)(props.task.team.id))

const groups = computed(() => {
  const listed = readValue(view.value)?.items ?? []
  const typeLoop = props.task.type.defaultLoop
  const main = props.leaveOut === undefined ? listed.find(loop => loop.id === typeLoop) : undefined

  return [
    {
      id: 'loops',
      label: `Start a Run for ${props.task.key}`,
      items: [...(main === undefined ? [] : [main]), ...otherLoops(listed, props.leaveOut ?? typeLoop ?? '')].map(
        loop => {
          const { label, description } = loopOption(loop)

          return {
            label,
            description,
            slug: loop.id,
            icon: 'i-lucide-play',
            onSelect: () => {
              open.value = false
              emit('choose', loop.id)
            }
          }
        }
      )
    },
    ...(props.movable
      ? [
          {
            id: 'task',
            label: props.task.key,
            items: [
              {
                label: 'Move to Team…',
                icon: 'i-lucide-arrow-right-left',
                kbds: ['M'],
                onSelect: () => {
                  open.value = false
                  emit('move')
                }
              }
            ]
          }
        ]
      : [])
  ]
})
</script>

<template>
  <UPopover
    v-model:open="open"
    :reference="reference"
    :content="{ align: 'end', side: 'bottom', sideOffset: 6 }" :ui="{ content: 'w-[min(20rem,calc(100vw-2rem))] p-0' }">
    <slot />
    <template #content>
      <div v-if="view.state === 'loading'" class="space-y-2 p-3" aria-busy="true" aria-label="Loading Loops">
        <USkeleton v-for="index in 3" :key="index" class="h-7" />
      </div>
      <div v-else-if="view.state === 'failed'" class="space-y-2 p-3" role="alert">
        <p class="text-sm text-error">The Loops could not be read. {{ view.message }}</p>
        <UButton label="Try again" size="xs" color="neutral" variant="outline" @click="reload" />
      </div>
      <UCommandPalette
        v-else
        :groups="groups"
        :fuse="{ fuseOptions: { keys: ['label', 'description', 'slug'] } }"
        placeholder="Search Loops…"
        class="max-h-80"
      >
        <template #empty>
          <p class="p-3 text-sm text-muted">
            {{ groups[0]?.items.length ? 'No Loop matches.' : 'No Loop can start a Run here yet.' }}
          </p>
        </template>
      </UCommandPalette>
    </template>
  </UPopover>
</template>
