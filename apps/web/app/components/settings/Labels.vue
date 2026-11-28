<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { Label } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage, readView } from '~/utils/kitman-atoms'
import { deleteLabelAtom, labelsAtom, updateLabelAtom } from '~/utils/labels'

const props = defineProps<{ workspaceId: string }>()

const labels = useAtomValue(() => labelsAtom(props.workspaceId))

const view = computed(() => readView(labels.value))

const registry = injectRegistry()

const reload = () => registry.refresh(labelsAtom(props.workspaceId))

const update = useAtomSet(() => updateLabelAtom, { mode: 'promiseExit' })

const remove = useAtomSet(() => deleteLabelAtom, { mode: 'promiseExit' })

const error = ref('')

const report = (exit: Exit.Exit<unknown, unknown>) => {
  error.value = Exit.isFailure(exit) ? failureMessage(exit.cause) : ''
}

const typed = (event: Event) => (event.target instanceof HTMLInputElement ? event.target.value : undefined)

const rename = (label: Label, name = '') => {
  if (name.trim() !== '' && name.trim() !== label.name)
    void update({ workspaceId: props.workspaceId, labelId: label.id, label: { name: name.trim() } }).then(report)
}

const recolour = (label: Label, color = label.color) => {
  if (color !== label.color)
    void update({ workspaceId: props.workspaceId, labelId: label.id, label: { color } }).then(report)
}

const destroy = (label: Label) => {
  void remove({ workspaceId: props.workspaceId, labelId: label.id }).then(report)
}
</script>

<template>
  <div>
    <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">Reading the Labels…</p>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Labels could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <p v-else-if="view.value.items.length === 0" class="text-sm text-muted">
      No Labels yet. Press L on a Task, or use Labels on a Task's page, and type a name to make one.
    </p>
    <ul v-else class="kitman-settings-list" aria-label="Labels">
      <li v-for="label in view.value.items" :key="label.id">
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <input
            type="color"
            class="kitman-workflow-swatch"
            :value="label.color"
            :aria-label="`Colour of ${label.name}`"
            @change="recolour(label, typed($event))"
          >
          <UInput
            :model-value="label.name"
            maxlength="60"
            size="sm"
            class="min-w-0 flex-1"
            :aria-label="`Name of ${label.name}`"
            @change="rename(label, typed($event))"
          />
        </div>
        <CommonConfirmAction
          label="Delete"
          :aria-label="`Delete ${label.name}`"
          :confirm-label="`Delete ${label.name} from every Task`"
          @confirm="destroy(label)"
        />
      </li>
    </ul>
    <UAlert
      v-if="view.state === 'stale'"
      class="mt-3"
      color="warning"
      variant="soft"
      title="Showing the Labels as last read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <UAlert v-if="error" class="mt-3" color="error" variant="soft" title="Not saved" :description="error" role="alert" />
  </div>
</template>
