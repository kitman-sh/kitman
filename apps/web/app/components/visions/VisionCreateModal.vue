<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import type { Vision } from '@kitman-sh/sdk/effect'
import { createVisionAtom } from '~/utils/visions'
import { missionStatuses } from '~/utils/missions'

const props = defineProps<{ workspaceId: string }>()

const open = defineModel<boolean>('open', { required: true })

const create = useAtomAction(createVisionAtom)

const name = ref('')

const description = ref('')

const status = ref<Vision['status']>('planned')

const targetDate = ref('')

const statusItems = missionStatuses.map(item => ({ label: item.label, value: item.value, icon: item.icon }))

const canCreate = computed(() => name.value.trim().length > 0)

const submit = () => {
  if (!canCreate.value) return

  return create
    .run({
      workspaceId: props.workspaceId,
      vision: {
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
    title="New vision"
    :description="`A goal that groups ${missionCopy.plural}. Add ${missionCopy.plural} from its page or link it from theirs.`"
    :dismissible="!create.pending.value"
  >
    <template #body>
      <form id="create-vision-form" class="space-y-5" @submit.prevent="submit">
        <UAlert
          v-if="create.failure.value"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="The Vision was not created"
          :description="create.failure.value"
          role="alert"
        />
        <UFormField label="Name" name="vision-name" required>
          <UInput v-model="name" autofocus maxlength="120" class="w-full" placeholder="e.g. Grow self-serve revenue" />
        </UFormField>
        <UFormField label="Description" name="vision-description" hint="Optional">
          <UTextarea v-model="description" :rows="3" autoresize class="w-full" />
        </UFormField>
        <div class="grid gap-4 sm:grid-cols-2">
          <UFormField label="Status" name="vision-status">
            <USelect v-model="status" :items="statusItems" class="w-full" />
          </UFormField>
          <UFormField label="Target date" name="vision-target-date" hint="Optional">
            <UInput v-model="targetDate" type="date" class="w-full" />
          </UFormField>
        </div>
        <p class="text-sm text-muted">You own it.</p>
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" :disabled="create.pending.value" :title="create.pending.value ? 'Wait until the vision is created' : undefined" @click="open = false" />
      <UButton
        type="submit"
        form="create-vision-form"
        label="Create vision"
        :loading="create.pending.value"
        :disabled="!canCreate"
        :title="canCreate ? undefined : 'Name the vision first'"
      />
    </template>
  </UModal>
</template>
