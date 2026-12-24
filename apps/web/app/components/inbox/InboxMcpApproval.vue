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

const pending = ref<'allow' | 'deny'>()

const failure = ref('')

const decide = async (option: 'allow' | 'deny') => {
  pending.value = option
  failure.value = ''

  try {
    await apiFetch(`/v1/mcp/approvals/${encodeURIComponent(props.executionId)}/answer`, {
      baseURL: config.public.kitmanApiBaseUrl,
      credentials: 'include',
      method: 'POST',
      body: { value: option }
    })
    toast.add({ title: option === 'allow' ? 'Allowed' : 'Denied', color: 'success', icon: 'i-lucide-check' })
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
      {{ payload.workspaceName ?? 'this Workspace' }}. The call runs only once someone allows it.
    </p>
    <div class="flex flex-wrap gap-2">
      <UButton
        icon="i-lucide-check"
        label="Allow"
        color="success"
        :variant="approveVariant"
        :loading="pending === 'allow'"
        :disabled="pending !== undefined"
        :title="pending === 'deny' ? 'Wait for the denial to be recorded' : undefined"
        @click="decide('allow')"
      />
      <UButton
        icon="i-lucide-x"
        label="Deny"
        color="error"
        variant="soft"
        :loading="pending === 'deny'"
        :disabled="pending !== undefined"
        :title="pending === 'allow' ? 'Wait for the approval to be recorded' : undefined"
        @click="decide('deny')"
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
