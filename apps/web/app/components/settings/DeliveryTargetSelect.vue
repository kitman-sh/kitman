<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import {
  projectDeliveryTargetAtom,
  deliveryTargetChoice,
  deliveryTargetFromChoice,
  deliveryTargetItems,
  deliversToWords,
  setDeliveryTargetAtom,
  teamDeliveryTargetAtom,
  workspaceDeliveryTargetAtom,
  type DeliveryTargetChoice
} from '~/utils/delivery-target'

/** One layer's delivery target: the Workspace's default, a Team's or a Project's, which inherit when unset. */
const props = defineProps<{
  layer: 'workspace' | 'team' | 'project'
  workspaceId: string
  teamId?: string
  projectId?: string
  label: string
  canChange: boolean
}>()

const atom = () =>
  props.layer === 'workspace'
    ? workspaceDeliveryTargetAtom(props.workspaceId)
    : props.layer === 'team'
      ? teamDeliveryTargetAtom(props.teamId ?? '')
      : projectDeliveryTargetAtom(`${props.workspaceId}/${props.projectId ?? ''}`)

const setting = useAtomValue(atom)

const view = computed(() => readView(setting.value))

const registry = injectRegistry()

const reload = () => registry.refresh(atom())

const save = useAtomSet(() => setDeliveryTargetAtom, { mode: 'promiseExit' })

const inherits = computed(() =>
  props.layer === 'workspace' ? undefined : props.layer === 'team' ? "The Workspace's" : "Its Team's"
)

const items = computed(() => deliveryTargetItems(inherits.value))

const choice = ref<DeliveryTargetChoice>('inherit')

watch(
  () => readValue(view.value),
  current => {
    if (current !== undefined) choice.value = deliveryTargetChoice(current)
  },
  { immediate: true }
)

const resolvedWords = computed(() => {
  const resolved = readValue(view.value)?.resolved

  return resolved === undefined ? undefined : deliversToWords(resolved)
})

const saving = ref(false)

const failure = ref('')

const toast = useToast()

const change = async (next: DeliveryTargetChoice) => {
  choice.value = next
  saving.value = true
  const target = deliveryTargetFromChoice(next)

  const exit = await save(
    props.layer === 'workspace'
      ? { layer: 'workspace', workspaceId: props.workspaceId, target }
      : props.layer === 'team'
        ? { layer: 'team', teamId: props.teamId ?? '', target }
        : { layer: 'project', workspaceId: props.workspaceId, projectId: props.projectId ?? '', target }
  )

  saving.value = false
  failure.value = Exit.isFailure(exit) ? failureMessage(exit.cause) : ''
  reload()

  if (Exit.isSuccess(exit)) toast.add({ title: 'Delivery target saved', color: 'success', icon: 'i-lucide-check' })
}
</script>

<template>
  <div class="space-y-1">
    <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">Reading where delivery lands…</p>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The delivery target could not be read"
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
        @update:model-value="change($event as DeliveryTargetChoice)"
      />
    </UFormField>
    <UAlert v-if="failure" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
  </div>
</template>
