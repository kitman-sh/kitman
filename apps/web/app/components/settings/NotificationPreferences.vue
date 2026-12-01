<script setup lang="ts">
import type { WorkspaceNotificationPreferences } from '@kitman/core'

const props = defineProps<{
  preferences: WorkspaceNotificationPreferences
  canChange: boolean
  disabledReason?: string
  save: (preferences: WorkspaceNotificationPreferences) => Promise<void>
}>()

const saving = ref<Partial<WorkspaceNotificationPreferences>>()

const failure = ref('')

const shown = computed(() => ({ ...props.preferences, ...saving.value }))

async function turn(preference: keyof WorkspaceNotificationPreferences, on: boolean) {
  saving.value = { [preference]: on }
  failure.value = ''

  try {
    await props.save({ ...props.preferences, [preference]: on })
  } catch (error) {
    failure.value = error instanceof Error ? error.message : 'That did not save.'
  } finally {
    saving.value = undefined
  }
}
</script>

<template>
  <dl class="kitman-settings-rows kitman-settings-rows-detail">
    <div>
      <dt>
        <strong>Decisions that need you</strong>
        <span>In your <NuxtLink to="/inbox" class="underline">Inbox</NuxtLink>; past ones are in the <NuxtLink to="/settings/audit" class="underline">Audit log</NuxtLink>.</span>
      </dt>
      <dd>
        <USwitch
          :model-value="shown.decisionsRequiringAttention"
          aria-label="Decisions that need you"
          :disabled="!canChange || saving !== undefined"
          :title="canChange ? undefined : disabledReason"
          :loading="saving?.decisionsRequiringAttention !== undefined"
          @update:model-value="on => turn('decisionsRequiringAttention', on)"
        />
      </dd>
    </div>
    <div>
      <dt><strong>Work ready for review</strong><span>Visible with its task and evidence.</span></dt>
      <dd>
        <USwitch
          :model-value="shown.workReadyForReview"
          aria-label="Work ready for review"
          :disabled="!canChange || saving !== undefined"
          :title="canChange ? undefined : disabledReason"
          :loading="saving?.workReadyForReview !== undefined"
          @update:model-value="on => turn('workReadyForReview', on)"
        />
      </dd>
    </div>
    <div>
      <dt><strong>Email and chat</strong><span>Unavailable because this workspace has no delivery channel configured. Push notifications are set per device below.</span></dt>
      <dd><UBadge color="neutral" variant="subtle" label="unavailable" /></dd>
    </div>
  </dl>
  <UAlert v-if="failure" color="error" variant="soft" title="Notification preferences were not saved" :description="failure" role="alert" />
</template>
