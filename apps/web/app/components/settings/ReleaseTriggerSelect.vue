<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import {
  maxWaitItems,
  projectReleaseTriggerAtom,
  releaseTriggerChoice,
  releaseTriggerFromChoice,
  releaseTriggerItems,
  releaseWhenWords,
  setReleaseTriggerAtom,
  teamReleaseTriggerAtom,
  waitWords,
  workspaceReleaseTriggerAtom,
  type ReleaseTriggerChoice
} from '~/utils/release-trigger'

/** One layer's release trigger: the Workspace's default, a Team's or a Project's, which inherit when unset. */
const props = defineProps<{
  layer: 'workspace' | 'team' | 'mission'
  workspaceId: string
  teamId?: string
  projectId?: string
  label: string
  canChange: boolean
}>()

const atom = () =>
  props.layer === 'workspace'
    ? workspaceReleaseTriggerAtom(props.workspaceId)
    : props.layer === 'team'
      ? teamReleaseTriggerAtom(props.teamId ?? '')
      : projectReleaseTriggerAtom(`${props.workspaceId}/${props.projectId ?? ''}`)

const setting = useAtomValue(atom)

const view = computed(() => readView(setting.value))

const registry = injectRegistry()

const reload = () => registry.refresh(atom())

const save = useAtomSet(() => setReleaseTriggerAtom, { mode: 'promiseExit' })

const inherits = computed(() =>
  props.layer === 'workspace' ? undefined : props.layer === 'team' ? "The Workspace's" : "Its Team's"
)

const items = computed(() => releaseTriggerItems(inherits.value))

const choice = ref<ReleaseTriggerChoice>('inherit')

watch(
  () => readValue(view.value),
  current => {
    if (current !== undefined) choice.value = releaseTriggerChoice(current)
  },
  { immediate: true }
)

const maxWait = computed(() => readValue(view.value)?.maxWaitMinutes)

const waits = computed(() => (maxWait.value === undefined ? [] : maxWaitItems(maxWait.value)))

const resolvedWords = computed(() => {
  const resolved = readValue(view.value)?.resolved

  if (resolved === undefined) return undefined

  return `${releaseWhenWords(resolved)}${maxWait.value === undefined ? '' : `; a merge waits ${waitWords(maxWait.value)} at most`}`
})

const saving = ref(false)

const failure = ref('')

const toast = useToast()

const change = async (next: ReleaseTriggerChoice, maxWaitMinutes?: number) => {
  choice.value = next
  saving.value = true

  const update = {
    trigger: releaseTriggerFromChoice(next),
    ...(maxWaitMinutes === undefined ? undefined : { maxWaitMinutes })
  }

  const exit = await save(
    props.layer === 'workspace'
      ? { layer: 'workspace', workspaceId: props.workspaceId, update }
      : props.layer === 'team'
        ? { layer: 'team', teamId: props.teamId ?? '', update }
        : { layer: 'mission', workspaceId: props.workspaceId, missionId: props.projectId ?? '', update }
  )

  saving.value = false
  failure.value = Exit.isFailure(exit) ? failureMessage(exit.cause) : ''
  reload()

  if (Exit.isSuccess(exit)) toast.add({ title: 'Release trigger saved', color: 'success', icon: 'i-lucide-check' })
}
</script>

<template>
  <div class="space-y-1">
    <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">Reading when Release runs…</p>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The release trigger could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <UFormField v-else :label="label" :help="resolvedWords === undefined ? undefined : `Runs use: ${resolvedWords}`">
      <USelect
        :model-value="choice"
        :items="items"
        class="w-64"
        :disabled="!canChange || saving"
        :aria-label="label"
        @update:model-value="change($event as ReleaseTriggerChoice)"
      />
    </UFormField>
    <UFormField v-if="choice === 'drain' && maxWait !== undefined" label="Longest a merge waits">
      <USelect
        :model-value="maxWait"
        :items="waits"
        class="w-64"
        :disabled="!canChange || saving"
        :aria-label="`${label}: longest a merge waits`"
        @update:model-value="change('drain', Number($event))"
      />
    </UFormField>
    <UAlert v-if="failure" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
  </div>
</template>
