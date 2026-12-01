<script setup lang="ts">
import type { Initiative } from '@kitman-sh/sdk/effect'
import { createInitiativeAtom } from '~/utils/initiatives'
import { projectStatuses } from '~/utils/projects'

const props = defineProps<{ workspaceId: string }>()

const open = defineModel<boolean>('open', { required: true })

const create = useAtomAction(createInitiativeAtom)

const name = ref('')

const description = ref('')

const status = ref<Initiative['status']>('planned')

const targetDate = ref('')

const statusItems = projectStatuses.map(item => ({ label: item.label, value: item.value, icon: item.icon }))

const canCreate = computed(() => name.value.trim().length > 0)

const submit = () => {
  if (!canCreate.value) return

  return create
    .run({
      workspaceId: props.workspaceId,
      initiative: {
        name: name.value.trim(),
        status: status.value,
        ...(description.value.trim() === '' ? undefined : { description: description.value.trim() }),
        ...(targetDate.value === '' ? undefined : { targetDate: targetDate.value })
      }
    })
    .then(created => {
      if (!created) return

      name.value = ''
      description.value = ''
      status.value = 'planned'
      targetDate.value = ''
      open.value = false
    })
}
</script>

<template>
  <UModal
    v-model:open="open"
    title="New initiative"
    description="A goal that groups Projects. Add Projects from its page or link it from theirs."
    :dismissible="!create.pending.value"
  >
    <template #body>
      <form id="create-initiative-form" class="space-y-5" @submit.prevent="submit">
        <UAlert
          v-if="create.failure.value"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="The Initiative was not created"
          :description="create.failure.value"
          role="alert"
        />
        <UFormField label="Name" name="initiative-name" required>
          <UInput v-model="name" autofocus maxlength="120" class="w-full" placeholder="e.g. Grow self-serve revenue" />
        </UFormField>
        <UFormField label="Description" name="initiative-description" hint="Optional">
          <UTextarea v-model="description" :rows="3" autoresize class="w-full" />
        </UFormField>
        <div class="grid gap-4 sm:grid-cols-2">
          <UFormField label="Status" name="initiative-status">
            <USelect v-model="status" :items="statusItems" class="w-full" />
          </UFormField>
          <UFormField label="Target date" name="initiative-target-date" hint="Optional">
            <UInput v-model="targetDate" type="date" class="w-full" />
          </UFormField>
        </div>
        <p class="text-sm text-muted">You own it.</p>
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" :disabled="create.pending.value" :title="create.pending.value ? 'Wait until the initiative is created' : undefined" @click="open = false" />
      <UButton
        type="submit"
        form="create-initiative-form"
        label="Create initiative"
        :loading="create.pending.value"
        :disabled="!canCreate"
        :title="canCreate ? undefined : 'Name the initiative first'"
      />
    </template>
  </UModal>
</template>
