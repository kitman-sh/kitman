<script setup lang="ts">
import { missionCopy, missionPath } from '~~/shared/types/mission-copy'
import type { Project } from '@kitman-sh/sdk/effect'
import { createMissionAtom, missionStatuses } from '~/utils/missions'

const props = defineProps<{ workspaceId: string }>()

const open = defineModel<boolean>('open', { required: true })

const create = useAtomAction(createMissionAtom)

const name = ref('')

const description = ref('')

const status = ref<Project['status']>('planned')

const targetDate = ref('')

const statusItems = missionStatuses.map(item => ({ label: item.label, value: item.value, icon: item.icon }))

const canCreate = computed(() => name.value.trim().length > 0)

const submit = () => {
  if (!canCreate.value) return

  return create
    .run({
      workspaceId: props.workspaceId,
      project: {
        name: name.value.trim(),
        status: status.value,
        ...(description.value.trim() === '' ? undefined : { description: description.value.trim() }),
        ...(targetDate.value === '' ? undefined : { targetDate: targetDate.value })
      }
    })
    .then(created => {
      if (!created || create.value.value === undefined) return

      const id = create.value.value.id

      name.value = ''
      description.value = ''
      status.value = 'planned'
      targetDate.value = ''
      open.value = false

      void navigateTo(missionPath(id))
    })
}
</script>

<template>
  <UModal v-model:open="open" :title="`New ${missionCopy.nounLower}`" :dismissible="!create.pending.value">
    <template #body>
      <form id="create-project-form" class="space-y-5" @submit.prevent="submit">
        <UAlert
          v-if="create.failure.value"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          :title="`The ${missionCopy.noun} was not created`"
          :description="create.failure.value"
          role="alert"
        />
        <UFormField label="Name" name="project-name" required>
          <UInput v-model="name" autofocus maxlength="120" class="w-full" placeholder="e.g. Self-serve onboarding" />
        </UFormField>
        <UFormField label="Description" name="project-description" hint="Optional">
          <UTextarea v-model="description" :rows="3" autoresize class="w-full" />
        </UFormField>
        <div class="grid gap-4 sm:grid-cols-2">
          <UFormField label="Status" name="project-status">
            <USelect v-model="status" :items="statusItems" class="w-full" />
          </UFormField>
          <UFormField label="Target date" name="project-target-date" hint="Optional">
            <UInput v-model="targetDate" type="date" class="w-full" />
          </UFormField>
        </div>
        <p class="text-sm text-muted">You lead it; add Milestones on its page.</p>
      </form>
    </template>
    <template #footer>
      <UButton label="Cancel" color="neutral" variant="ghost" :disabled="create.pending.value" :title="create.pending.value ? `Wait until the ${missionCopy.noun} is created` : undefined" @click="open = false" />
      <UButton
        type="submit"
        form="create-project-form"
        :label="`Create ${missionCopy.nounLower}`"
        :loading="create.pending.value"
        :disabled="!canCreate"
        :title="canCreate ? undefined : `Name the ${missionCopy.noun} first`"
      />
    </template>
  </UModal>
</template>
