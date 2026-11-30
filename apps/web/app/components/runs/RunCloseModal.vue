<script setup lang="ts">
import type { Run, RunClosureKind } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'

const props = defineProps<{ readonly runId: string }>()

const emit = defineEmits<{ closed: [run: Run] }>()

const open = defineModel<boolean>('open', { required: true })

const config = useRuntimeConfig()

const kind = ref<RunClosureKind>('complete')

const reason = ref('')

const pending = ref(false)

const error = ref('')

async function close() {
  pending.value = true
  error.value = ''

  try {
    const closed = await browserFetchJson<Run>(
      'closeRun',
      `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(props.runId)}/close`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: kind.value, ...(reason.value.trim() ? { reason: reason.value.trim() } : undefined) })
      }
    )

    open.value = false
    reason.value = ''
    emit('closed', closed)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : 'Close failed.'
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" title="Close this Run?" description="Record how the work ended. A Run still going is stopped first; a closed Run cannot be resumed.">
    <template #body>
      <div class="space-y-4">
        <UFormField label="How it ended">
          <USelect v-model="kind" :items="[{ label: 'Complete', value: 'complete' }, { label: 'Abandoned', value: 'abandoned' }]" class="w-full" />
        </UFormField>
        <UFormField label="Reason" description="Optional.">
          <UTextarea v-model="reason" class="w-full" :maxlength="2000" :rows="3" placeholder="e.g. Merged by hand in !512" />
        </UFormField>
        <UAlert v-if="error" color="error" variant="soft" title="Close failed" :description="error" role="alert" />
      </div>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
      <UButton label="Close Run" icon="i-lucide-circle-check" :loading="pending" @click="close" />
    </template>
  </UModal>
</template>
