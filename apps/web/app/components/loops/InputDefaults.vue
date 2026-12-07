<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import {
  inputDefaultEntryItems,
  inputDefaultFormChange,
  inputDefaultFormFields,
  inputDefaultProblemWords,
  inputDefaultsAtom,
  inputDefaultsKey,
  inputDefaultStartsWords,
  setInputDefaultsAtom,
  type InputDefaultFormField
} from '~/utils/input-defaults'

/** One layer's Input Defaults for a Loop: the Workspace's, a Team's or a Mission's, as a form drawn from its Input. */
const props = defineProps<{
  workspaceId: string
  loopId: string
  teamId?: string | undefined
  missionId?: string | undefined
  canChange: boolean
}>()

const scope = computed(() => ({
  workspaceId: props.workspaceId,
  ...(props.teamId === undefined ? undefined : { teamId: props.teamId }),
  ...(props.missionId === undefined ? undefined : { missionId: props.missionId })
}))

const atom = () => inputDefaultsAtom(inputDefaultsKey(scope.value, props.loopId))

const setting = useAtomValue(atom)

const view = computed(() => readView(setting.value))

const settings = computed(() => readValue(view.value))

const registry = injectRegistry()

const reload = () => registry.refresh(atom())

const chosen = ref('0')

const entry = computed(() => settings.value?.defaults[Number(chosen.value)])

const fields = ref<InputDefaultFormField[]>([])

watch(
  [settings, entry],
  ([current, selected]) => {
    fields.value = current === undefined || selected === undefined ? [] : inputDefaultFormFields(current, selected)
  },
  { immediate: true }
)

const save = useAtomSet(() => setInputDefaultsAtom, { mode: 'promiseExit' })

const saving = ref(false)

const failure = ref('')

const toast = useToast()

const finish = (exit: Exit.Exit<unknown, unknown>, saved: string) => {
  saving.value = false
  failure.value = Exit.isFailure(exit) ? failureMessage(exit.cause) : ''
  reload()

  if (Exit.isSuccess(exit)) toast.add({ title: saved, color: 'success', icon: 'i-lucide-check' })
}

const when = computed(() => (entry.value?.when === undefined ? undefined : { when: entry.value.when }))

const submit = async () => {
  if (entry.value === undefined) return

  const change = inputDefaultFormChange(entry.value, fields.value)

  if (!change.ok) {
    failure.value = `${change.field} does not hold a value of its type`

    return
  }

  saving.value = true

  finish(
    await save({
      ...scope.value,
      loopId: props.loopId,
      change: { ...when.value, values: change.values, unset: [...change.unset] }
    }),
    'Input Defaults saved'
  )
}

const turnOff = async (off: boolean) => {
  if (when.value === undefined) return
  saving.value = true
  finish(await save({ ...scope.value, loopId: props.loopId, change: { ...when.value, off } }), off ? 'Turned off' : 'Turned back on')
}

const starts = computed(() => (entry.value === undefined ? undefined : inputDefaultStartsWords(entry.value)))

const clear = async () => {
  saving.value = true
  finish(await save({ ...scope.value, loopId: props.loopId, clear: { ...when.value } }), 'Input Defaults cleared')
}
</script>

<template>
  <div class="space-y-3">
    <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">Reading Input Defaults…</p>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Input Defaults could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <p v-else-if="settings && !settings.resolved" class="text-sm text-muted">The Loop resolves to nothing here.</p>
    <template v-else-if="settings && entry">
      <UFormField label="For">
        <USelect v-model="chosen" :items="inputDefaultEntryItems(settings)" class="w-72" aria-label="Which Runs these defaults reach" />
      </UFormField>
      <p v-if="starts" class="text-sm" :class="entry.starts?.on ? 'text-muted' : 'text-warning'" role="status">{{ starts }}</p>
      <USwitch
        v-if="entry.when !== undefined"
        :model-value="entry.off"
        :label="`Turn ${entry.when} off here`"
        :disabled="!canChange || saving"
        @update:model-value="turnOff"
      />
      <UAlert
        v-if="entry.problems.length > 0"
        color="warning"
        variant="soft"
        icon="i-lucide-triangle-alert"
        title="The Loop's Input refuses these defaults"
        :description="`A Run that would take one starts nothing: ${inputDefaultProblemWords(entry).join('; ')}`"
      />
      <form class="space-y-3" @submit.prevent="submit">
        <p v-if="fields.length === 0" class="text-sm text-muted">This Loop takes no Input.</p>
        <UFormField
          v-for="field in fields"
          :key="field.name"
          :label="field.name"
          :description="field.description"
          :help="field.inherited ?? 'Inherits nothing'"
          :error="field.problem"
        >
          <USelect
            v-if="field.type === 'boolean'"
            v-model="field.value"
            :items="[{ label: 'Inherit', value: '' }, { label: 'true', value: 'true' }, { label: 'false', value: 'false' }]"
            class="w-full"
            :disabled="!canChange"
          />
          <UTextarea v-else-if="field.type === 'json'" v-model="field.value" class="w-full" :rows="2" placeholder="JSON, or empty to inherit" :disabled="!canChange" />
          <UInput v-else v-model="field.value" class="w-full" :type="field.type === 'number' ? 'number' : 'text'" placeholder="Empty to inherit" :disabled="!canChange" />
        </UFormField>
        <div v-if="canChange && fields.length > 0" class="flex gap-2">
          <UButton type="submit" label="Save" variant="soft" :loading="saving" :disabled="saving" />
          <UButton color="neutral" variant="outline" label="Clear" :disabled="saving" :title="saving ? 'Wait until it is saved' : undefined" @click="clear" />
        </div>
      </form>
      <UAlert v-if="failure" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
    </template>
  </div>
</template>
