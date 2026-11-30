<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { proposedMemoryAtom, reviewMemoryAtom } from '~/utils/knowledge'

const props = defineProps<{ workspaceId: string; memoryId: string }>()

const proposed = useAtomValue(() => proposedMemoryAtom(props.workspaceId))

const view = computed(() => readView(proposed.value))

const memory = computed(() => readValue(view.value)?.items.find(item => item.id === props.memoryId))

const review = useAtomAction(reviewMemoryAtom)

const acceptVariant = useMainActionVariant(() => memory.value !== undefined)

const pending = ref<'accept' | 'reject'>()

const toast = useToast()

const registry = injectRegistry()

const decide = async (accept: boolean) => {
  pending.value = accept ? 'accept' : 'reject'

  if (await review.run({ workspaceId: props.workspaceId, memoryId: props.memoryId, accept })) {
    toast.add({ title: accept ? 'Memory accepted' : 'Memory rejected', color: 'success', icon: 'i-lucide-check' })
    registry.refresh(proposedMemoryAtom(props.workspaceId))
  }

  pending.value = undefined
}
</script>

<template>
  <div v-if="view.state === 'loading'" class="space-y-3" aria-busy="true" aria-label="Loading the Memory">
    <USkeleton class="h-24" />
  </div>
  <UAlert
    v-else-if="view.state === 'failed'"
    color="error"
    variant="soft"
    icon="i-lucide-circle-alert"
    title="The Memory could not be read"
    :description="view.message"
  />
  <p v-else-if="!memory" class="text-sm text-muted">This Memory is reviewed.</p>
  <article v-else class="space-y-5" aria-label="Proposed Memory">
    <section class="kitman-inbox-action space-y-3" aria-labelledby="inbox-memory-heading">
      <h2 id="inbox-memory-heading" class="text-sm font-semibold text-highlighted">Your review</h2>
      <div class="flex flex-wrap gap-2">
        <UButton
          icon="i-lucide-check"
          label="Accept"
          color="success"
          :variant="acceptVariant"
          :loading="pending === 'accept'"
          :disabled="pending !== undefined"
          :title="pending === 'reject' ? 'Wait for the rejection to be recorded' : undefined"
          @click="decide(true)"
        />
        <UButton
          icon="i-lucide-x"
          label="Reject"
          color="error"
          variant="soft"
          :loading="pending === 'reject'"
          :disabled="pending !== undefined"
          :title="pending === 'accept' ? 'Wait for the acceptance to be recorded' : undefined"
          @click="decide(false)"
        />
        <UButton to="/knowledge" label="Edit in Knowledge" color="neutral" variant="ghost" />
      </div>
      <UAlert
        v-if="review.failure.value"
        color="error"
        variant="soft"
        title="The review was not recorded"
        :description="review.failure.value"
        role="alert"
      />
    </section>
    <blockquote class="text-sm whitespace-pre-wrap">{{ memory.content }}</blockquote>
    <NuxtLink
      v-if="memory.sourceType === 'run' && memory.sourceId"
      :to="`/runs/${encodeURIComponent(memory.sourceId)}`"
      class="text-sm"
    >
      The Run that proposed it
    </NuxtLink>
  </article>
</template>
