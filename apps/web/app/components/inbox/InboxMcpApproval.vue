<script setup lang="ts">
import { injectRegistry } from '@effect/atom-vue'
import type { InboxItem } from '@kitman/core'
import { apiFetch } from '~/utils/browser-request'
import { inboxAtom, inboxCountsAtom } from '~/utils/inbox-atoms'

const props = defineProps<{ workspaceId: string; userId: string; executionId: string; item: InboxItem }>()

const payload = computed(() => props.item.notifications[0]?.payload ?? {})

const config = useRuntimeConfig()

const registry = injectRegistry()

const toast = useToast()

const approveVariant = useMainActionVariant()

const pending = ref<'approve' | 'reject'>()

const failure = ref('')

const decide = async (action: 'approve' | 'reject') => {
  pending.value = action
  failure.value = ''

  try {
    await apiFetch(`/v1/mcp/approvals/${encodeURIComponent(props.executionId)}/${action}`, {
      baseURL: config.public.kitmanApiBaseUrl,
      credentials: 'include',
      method: 'POST'
    })
    toast.add({ title: action === 'approve' ? 'Approved' : 'Rejected', color: 'success', icon: 'i-lucide-check' })
    registry.refresh(inboxAtom(props.workspaceId)(props.userId)('inbox'))
    registry.refresh(inboxCountsAtom(props.workspaceId)(props.userId))
  } catch (error) {
    failure.value = error instanceof Error ? error.message : 'The decision was not recorded.'
  } finally {
    pending.value = undefined
  }
}
</script>

<template>
  <section class="kitman-inbox-action space-y-3" aria-labelledby="inbox-mcp-approval-heading">
    <h2 id="inbox-mcp-approval-heading" class="text-sm font-semibold text-highlighted">Your decision</h2>
    <p class="text-sm">
      An agent called <code>{{ payload.toolName ?? 'an MCP tool' }}</code> in
      {{ payload.workspaceName ?? 'this Workspace' }}. The call runs only once someone approves it.
    </p>
    <div class="flex flex-wrap gap-2">
      <UButton
        icon="i-lucide-check"
        label="Approve"
        color="success"
        :variant="approveVariant"
        :loading="pending === 'approve'"
        :disabled="pending !== undefined"
        :title="pending === 'reject' ? 'Wait for the rejection to be recorded' : undefined"
        @click="decide('approve')"
      />
      <UButton
        icon="i-lucide-x"
        label="Reject"
        color="error"
        variant="soft"
        :loading="pending === 'reject'"
        :disabled="pending !== undefined"
        :title="pending === 'approve' ? 'Wait for the approval to be recorded' : undefined"
        @click="decide('reject')"
      />
    </div>
    <UAlert
      v-if="failure"
      color="error"
      variant="soft"
      title="The decision was not recorded"
      :description="failure"
      role="alert"
    />
  </section>
</template>
