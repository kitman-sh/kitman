<script setup lang="ts">
import { useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { startRunAtom, taskLoopsAtom } from '~/utils/task-atoms'
import { revertable, revertLaunch, revertLoop, type ChangeDelivery } from '~/utils/task-delivery'

/** Offers Revert for a merged change of the Task's Team, when that Team has the Loop, with the reason it comes out. */
const props = defineProps<{ workspaceId: string; task: TeamTask; change: ChangeDelivery }>()

const loops = useAtomValue(() => taskLoopsAtom(props.workspaceId)(props.task.team.id))

const offered = computed(
  () =>
    revertable(props.change, props.task.team.id) && (readValue(readView(loops.value))?.items.some(loop => loop.id === revertLoop) ?? false)
)

const start = useAtomSet(() => startRunAtom, { mode: 'promiseExit' })

const toast = useToast()

const starting = ref(false)

const asking = ref(false)

const reason = ref('')

const revert = async () => {
  starting.value = true

  try {
    const exit = await start(revertLaunch(props.workspaceId, props.task, props.change, reason.value))

    if (Exit.isFailure(exit))
      return toast.add({
        title: 'Revert did not start',
        description: failureMessage(exit.cause),
        color: 'error',
        icon: 'i-lucide-circle-alert'
      })

    toast.add({
      title: `Revert started for #${props.change.number}`,
      description: 'It asks before it opens a revert that later changes depend on.',
      color: 'success',
      icon: 'i-lucide-undo-2',
      actions: [{ label: 'Open the Run', to: `/runs/${encodeURIComponent(exit.value.run.id)}` }]
    })
    asking.value = false
    reason.value = ''
  } finally {
    starting.value = false
  }
}
</script>

<template>
  <template v-if="offered">
    <UButton
      v-if="!asking"
      size="xs"
      color="neutral"
      variant="ghost"
      icon="i-lucide-undo-2"
      label="Revert"
      :aria-label="`Revert #${change.number} out of ${change.branch}`"
      class="shrink-0"
      data-revert-change
      @click="asking = true"
    />
    <form v-else class="flex flex-wrap items-center gap-1" data-revert-form @submit.prevent="revert">
      <UInput
        v-model="reason"
        size="xs"
        placeholder="Why it comes out"
        :aria-label="`Why #${change.number} comes out`"
        autofocus
      />
      <UButton
        type="submit"
        size="xs"
        color="neutral"
        icon="i-lucide-undo-2"
        label="Revert"
        :loading="starting"
        data-revert-start
      />
      <UButton size="xs" color="neutral" variant="ghost" label="Cancel" @click="asking = false" />
    </form>
  </template>
</template>
