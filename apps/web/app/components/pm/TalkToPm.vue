<script setup lang="ts">
import type { PmSubjectRef } from '~/utils/pm'

const props = defineProps<PmSubjectRef>()

const open = ref(false)

const feedback = ref<string>()

const command = computed(() => `kitman pm ${props.id} --workspace ${props.workspaceId}`)

async function copy() {
  try {
    await navigator.clipboard.writeText(command.value)
    feedback.value = 'Command copied.'
  } catch {
    feedback.value = 'The command could not be copied. Select it and copy it yourself.'
  }
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="Talk to PM"
    :description="`Run this in your terminal to talk to the ${kind === 'vision' ? 'Vision' : 'Mission'}'s PM on your own Harness.`"
  >
    <UButton size="sm" color="neutral" variant="outline" icon="i-lucide-messages-square">Talk to PM</UButton>
    <template #body>
      <div class="space-y-3">
        <UFormField label="Command">
          <div class="flex items-center gap-2">
            <UInput :model-value="command" readonly class="min-w-0 flex-1 font-mono" aria-label="kitman pm command" />
            <UButton icon="i-lucide-copy" label="Copy" color="neutral" variant="outline" @click="copy" />
          </div>
        </UFormField>
        <p class="text-sm text-muted">
          What you decide reaches Kitman only as Memory about it, steers to its running PM<span v-if="kind === 'vision'"
            >, and its mission Proposals and shaping</span
          >.
        </p>
        <p v-if="feedback" class="text-sm text-muted" role="status">{{ feedback }}</p>
      </div>
    </template>
  </UModal>
</template>
