<script setup lang="ts">
import { useAtomSet } from '@effect/atom-vue'
import type { FeedbackKind, FeedbackPreview } from '@kitman/core'
import { feedbackPayloadText } from '@kitman/core/kitman-feedback'
import * as Exit from 'effect/Exit'
import { failureMessage } from '~/utils/kitman-atoms'
import { previewFeedbackAtom, sendFeedbackAtom } from '~/utils/kitman-feedback'

const props = defineProps<{
  workspaceId: string
  /** An agent's idea draft the person sends as their own. */
  draft?: { readonly id: string; readonly text: string }
}>()

const emit = defineEmits<{ sent: [] }>()

const kind = ref<FeedbackKind>(props.draft === undefined ? 'bug' : 'idea')

const text = ref(props.draft?.text ?? '')

const runs = ref('')

const preview = shallowRef<FeedbackPreview>()

const error = ref('')

const busy = ref(false)

const sent = ref(false)

const kinds = [
  { label: 'Bug', value: 'bug' },
  { label: 'Idea', value: 'idea' }
]

const previewOf = useAtomSet(() => previewFeedbackAtom, { mode: 'promiseExit' })

const send = useAtomSet(() => sendFeedbackAtom, { mode: 'promiseExit' })

/** Any edit drops the preview, so only what was shown can be sent. */
watch([kind, text, runs], () => {
  preview.value = undefined
})

const showPreview = async () => {
  error.value = ''
  busy.value = true
  const runIds = kind.value === 'bug' ? runs.value.split(/[\s,]+/u).filter(Boolean) : []

  try {
    const exit = await previewOf({
      workspaceId: props.workspaceId,
      request: {
        kind: kind.value,
        text: text.value,
        ...(runIds.length === 0 ? undefined : { runIds }),
        ...(props.draft === undefined ? undefined : { draftId: props.draft.id })
      }
    })

    if (Exit.isFailure(exit)) error.value = failureMessage(exit.cause)
    else preview.value = exit.value
  } finally {
    busy.value = false
  }
}

const confirmSend = async () => {
  const shown = preview.value

  if (shown === undefined) return
  error.value = ''
  busy.value = true

  try {
    const exit = await send({ workspaceId: props.workspaceId, previewToken: shown.previewToken })

    if (Exit.isFailure(exit)) error.value = failureMessage(exit.cause)
    else {
      sent.value = true
      emit('sent')
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-3">
    <p v-if="sent" role="status">Sent to Kitman. Thank you.</p>
    <template v-else>
      <URadioGroup v-if="draft === undefined" v-model="kind" :items="kinds" orientation="horizontal" legend="Kind" />
      <UFormField label="What happened, or what you would like" required>
        <UTextarea v-model="text" :rows="5" class="w-full" aria-label="Feedback text" />
      </UFormField>
      <UFormField v-if="kind === 'bug'" label="Failed Runs to attach (optional)" help="Run ids, separated by spaces">
        <UInput v-model="runs" class="w-full" aria-label="Run ids" />
      </UFormField>
      <p v-if="error" class="text-sm text-error" role="alert">{{ error }}</p>
      <section v-if="preview" aria-label="Feedback preview">
        <p class="text-sm">Kitman will receive exactly this, and nothing else:</p>
        <pre class="text-xs overflow-auto max-h-64" data-testid="feedback-preview">{{ feedbackPayloadText(preview.payload) }}</pre>
        <UButton label="Send to Kitman" icon="i-lucide-send" :loading="busy" @click="confirmSend" />
      </section>
      <UButton
        v-else
        label="Preview"
        color="neutral"
        variant="outline"
        :disabled="text.trim() === ''"
        :title="text.trim() === '' ? 'Write what happened or what you would like first' : undefined"
        :loading="busy"
        @click="showPreview"
      />
    </template>
  </div>
</template>
