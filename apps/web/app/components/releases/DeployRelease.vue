<script setup lang="ts">
import { useAtomSet } from '@effect/atom-vue'
import type { DeployTargetsView } from '@kitman/core'
import * as Exit from 'effect/Exit'
import { deployLaunch } from '~/utils/deploy-targets'
import { failureMessage } from '~/utils/kitman-atoms'
import { startRunAtom } from '~/utils/task-atoms'

const props = defineProps<{
  workspaceId: string
  view: Pick<DeployTargetsView, 'repoBindingId' | 'teamId'>
  target: string
  tag: string
}>()

const start = useAtomSet(() => startRunAtom, { mode: 'promiseExit' })

const toast = useToast()

const confirming = ref(false)

const starting = ref(false)

const deploy = async () => {
  starting.value = true

  try {
    const exit = await start(deployLaunch(props.workspaceId, props.view, props.target, props.tag))

    if (Exit.isFailure(exit))
      return toast.add({
        title: 'Deploy did not start',
        description: failureMessage(exit.cause),
        color: 'error',
        icon: 'i-lucide-circle-alert'
      })

    toast.add({
      title: `Deploying ${props.tag} to ${props.target}`,
      description: `It asks before it takes away work ${props.target} runs that ${props.tag} lacks.`,
      color: 'success',
      icon: 'i-lucide-rocket',
      actions: [{ label: 'Open the Run', to: `/runs/${encodeURIComponent(exit.value.run.id)}` }]
    })
    confirming.value = false
  } finally {
    starting.value = false
  }
}
</script>

<template>
  <UButton
    v-if="!confirming"
    size="xs"
    color="neutral"
    variant="soft"
    icon="i-lucide-rocket"
    label="Deploy"
    :aria-label="`Deploy ${tag} to ${target}`"
    data-deploy-release
    @click="confirming = true"
  />
  <div v-else class="flex flex-wrap items-center gap-2" role="group" :aria-label="`Confirm deploying ${tag} to ${target}`">
    <span class="text-sm [overflow-wrap:anywhere]">Deploy {{ tag }} to {{ target }}?</span>
    <UButton size="xs" color="primary" icon="i-lucide-rocket" label="Deploy" :loading="starting" data-deploy-start @click="deploy" />
    <UButton size="xs" color="neutral" variant="ghost" label="Cancel" @click="confirming = false" />
  </div>
</template>
