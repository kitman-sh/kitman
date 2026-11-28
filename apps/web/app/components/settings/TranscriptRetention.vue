<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import * as Exit from 'effect/Exit'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import {
  retentionDraft,
  retentionFromDraft,
  setTranscriptRetentionAtom,
  transcriptRetentionAtom,
  type RetentionDraft
} from '~/utils/transcript-retention'

const props = defineProps<{ workspaceId: string; canChange: boolean }>()

const retention = useAtomValue(() => transcriptRetentionAtom(props.workspaceId))

const view = computed(() => readView(retention.value))

const registry = injectRegistry()

const reload = () => registry.refresh(transcriptRetentionAtom(props.workspaceId))

const save = useAtomSet(() => setTranscriptRetentionAtom, { mode: 'promiseExit' })

const draft = reactive<RetentionDraft>({ keep: 'run', days: '' })

watch(
  () => readValue(view.value),
  current => {
    if (current !== undefined) Object.assign(draft, retentionDraft(current))
  },
  { immediate: true }
)

const submitted = ref(false)

const parsed = computed(() => retentionFromDraft(draft))

const fieldError = computed(() => (submitted.value && !parsed.value.ok ? parsed.value.error : undefined))

const saving = ref(false)

const failure = ref('')

const toast = useToast()

const submit = async () => {
  submitted.value = true

  if (!parsed.value.ok) return

  saving.value = true
  const exit = await save({ workspaceId: props.workspaceId, retention: parsed.value.value })
  saving.value = false
  failure.value = Exit.isFailure(exit) ? failureMessage(exit.cause) : ''

  if (Exit.isSuccess(exit)) {
    submitted.value = false
    reload()
    toast.add({ title: 'Transcript retention saved', color: 'success', icon: 'i-lucide-check' })
  }
}
</script>

<template>
  <section class="kitman-settings-section" aria-labelledby="transcript-retention-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="transcript-retention-heading">Transcript retention</h2>
        <p>
          How long this Workspace keeps what agents said and did in a Run. Unless you set a number of days, a Transcript
          lasts as long as its Run.
        </p>
      </div>
    </div>
    <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">Reading how long Transcripts are kept…</p>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Transcript retention could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <form v-else class="space-y-4" novalidate @submit.prevent="submit">
      <URadioGroup
        v-model="draft.keep"
        legend="Keep each Transcript"
        :disabled="!canChange"
        :items="[
          { label: 'As long as its Run', value: 'run' },
          { label: 'For a number of days', value: 'days' }
        ]"
      />
      <UFormField v-if="draft.keep === 'days'" label="Days" name="retention-days" :error="fieldError">
        <UInput v-model="draft.days" inputmode="numeric" class="w-32" :disabled="!canChange" />
      </UFormField>
      <UButton v-if="canChange" type="submit" label="Save retention" :loading="saving" />
      <p v-else class="kitman-settings-note">Only admins can change how long Transcripts are kept.</p>
      <UAlert v-if="failure" color="error" variant="soft" title="Not saved" :description="failure" role="alert" />
    </form>
  </section>
</template>
