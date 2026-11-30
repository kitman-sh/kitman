<script setup lang="ts">
import type { SavedView } from '@kitman-sh/sdk/effect'
import { createSavedViewAtom } from '~/utils/saved-view-atoms'
import type { TaskQuery } from '~/utils/task-query'

/** Without a Team, a view can only be personal or the Workspace's. */
const props = defineProps<{ workspaceId: string; teamId?: string; teamName?: string; query: TaskQuery; name?: string }>()

const emit = defineEmits<{ saved: [view: SavedView] }>()

const open = defineModel<boolean>('open', { default: false })

const create = useAtomAction(createSavedViewAtom)

const viewName = ref('')

const scope = ref<'personal' | 'team' | 'workspace'>('personal')

watch(open, opened => {
  if (opened) viewName.value = props.name ?? ''
})

const scopes = computed(() => [
  { label: 'Only me', value: 'personal' as const },
  ...(props.teamId === undefined ? [] : [{ label: `Team ${props.teamName ?? ''}`.trim(), value: 'team' as const }]),
  { label: 'Everyone in the Workspace', value: 'workspace' as const }
])

const submit = () => {
  if (viewName.value.trim() === '' || create.pending.value) return

  return create
    .run({
      workspaceId: props.workspaceId,
      view: {
        name: viewName.value.trim(),
        scope: scope.value,
        ...(scope.value === 'team' && props.teamId !== undefined ? { teamId: props.teamId } : undefined),
        query: props.query
      }
    })
    .then(saved => {
      const view = create.value.value

      if (!saved || view === undefined) return

      open.value = false
      emit('saved', view)
    })
}
</script>

<template>
  <UModal v-model:open="open" title="Save view" :dismissible="!create.pending.value">
    <template #body>
      <form id="save-view-form" class="space-y-4" @submit.prevent="submit">
        <UAlert
          v-if="create.failure.value"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="The view was not saved"
          :description="create.failure.value"
          role="alert"
        />
        <UFormField label="Name" name="view-name" required>
          <UInput v-model="viewName" autofocus class="w-full" maxlength="80" />
        </UFormField>
        <UFormField label="Who sees it" name="view-scope">
          <URadioGroup v-model="scope" :items="scopes" />
        </UFormField>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton
          type="submit"
          form="save-view-form"
          label="Save view"
          :loading="create.pending.value"
          :disabled="viewName.trim() === ''"
          :title="viewName.trim() === '' ? 'Name the view first' : undefined"
        />
      </div>
    </template>
  </UModal>
</template>
