<script setup lang="ts">
import type { RunSteer, RunSteerInput, RunSteerSent } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { steerDeliveryWords } from '~/utils/run-timeline'

const props = defineProps<{
  readonly runId: string
  readonly stepAttemptId?: string
  readonly stepName?: string
  readonly agentId?: string
  /** The Run's steers as last read, so a sent note's delivery follows the Run as it changes. */
  readonly steers?: readonly RunSteer[]
}>()

const emit = defineEmits<{ sent: [] }>()

const config = useRuntimeConfig()

const text = ref('')

const sent = ref<RunSteer>()

const failure = ref('')

const sending = ref(false)

const inputId = useId()

const latest = computed(() => {
  const note = sent.value

  return note === undefined ? undefined : (props.steers?.find(steer => steer.id === note.id) ?? note)
})

const sendVariant = useMainActionVariant()

const deliveryColor = { queued: 'neutral', delivered: 'success', failed: 'error' } as const

async function steer() {
  const note = text.value.trim()

  if (!note || sending.value) return
  sending.value = true
  failure.value = ''

  try {
    const result = await browserFetchJson<RunSteerSent>(
      'steerRun',
      `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(props.runId)}/steer`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: note,
          ...(props.stepAttemptId === undefined ? undefined : { stepAttemptId: props.stepAttemptId }),
          idempotencyKey: crypto.randomUUID()
        } satisfies RunSteerInput)
      }
    )

    text.value = ''
    sent.value = result.steer
    emit('sent')
  } catch (error) {
    failure.value = error instanceof Error ? error.message : 'The note was not sent.'
  } finally {
    sending.value = false
  }
}
</script>

<template>
  <form class="kitman-step-steer" @submit.prevent="steer">
    <label :for="inputId" class="text-sm font-semibold">Steer {{ agentId ?? 'the agent' }}</label>
    <UTextarea
      :id="inputId"
      v-model="text"
      class="w-full"
      placeholder="e.g. Keep the public API unchanged"
      :rows="2"
      autoresize
      @keydown.enter.exact.prevent="steer"
    />
    <div class="kitman-step-steer-row">
      <span class="text-xs text-muted">
        It reaches the live agent<template v-if="stepName"> in {{ stepName }}</template>, or the next agent Step, and is kept in the Transcript.
      </span>
      <UButton type="submit" label="Send to the agent" icon="i-lucide-send" size="sm" :variant="sendVariant" :loading="sending" :disabled="!text.trim()" :title="!text.trim() ? 'Write what the agent should know first' : undefined" />
    </div>
    <p class="flex flex-wrap items-center gap-2 text-sm text-muted" role="status">
      <template v-if="latest">
        <UBadge :color="deliveryColor[latest.delivery]" variant="subtle" size="sm" :label="latest.delivery" />
        <span>{{ steerDeliveryWords(latest) }}</span>
      </template>
    </p>
    <p v-if="failure" class="text-sm text-error" role="alert">
      <UBadge color="error" variant="subtle" size="sm" label="failed" />
      {{ failure }}
    </p>
  </form>
</template>
