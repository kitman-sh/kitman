<script setup lang="ts">
import type { Workspace } from '@kitman/core'
import { BrowserRequestError } from '~/utils/browser-request'
import { imagePreview } from '~/utils/profile-settings'
import { workspaceDraft, workspaceEdit, type WorkspaceDraft } from '~/utils/workspace-general'

const props = defineProps<{
  workspace: Workspace | undefined
  workspaceId: string
  canChange: boolean
  roleLabel: string
  loadFailed: boolean
}>()

const emit = defineEmits<{ retry: [] }>()

/** Undefined while the Workspace switched to is loading. */
const loaded = computed(() => (props.workspace?.id === props.workspaceId ? props.workspace : undefined))

const draft = reactive<WorkspaceDraft>({ name: '', slug: '', logo: '' })

const submitted = ref(false)

const save = useWorkspaceUpdateMutation(toRef(props, 'workspaceId'))

const fill = () => Object.assign(draft, loaded.value ? workspaceDraft(loaded.value) : { name: '', slug: '', logo: '' })

const reset = () => {
  fill()
  submitted.value = false
  save.reset()
}

const untouchedSince = (workspace: Workspace) => {
  const since = workspaceEdit(workspace, draft)

  return since.ok && Object.keys(since.update).length === 0
}

watch(() => props.workspaceId, reset)

// A refetch, such as after saving the Release channel, keeps what the person is typing.
watch(
  loaded,
  (next, previous) => {
    if (previous === undefined || next?.id !== previous.id || untouchedSince(previous)) fill()
  },
  { immediate: true }
)

const edit = computed(() => (loaded.value ? workspaceEdit(loaded.value, draft) : undefined))

const errors = computed(() => (submitted.value && edit.value?.ok === false ? edit.value.errors : {}))

const dirty = computed(() => edit.value !== undefined && (!edit.value.ok || Object.keys(edit.value.update).length > 0))

const editable = computed(() => props.canChange && loaded.value !== undefined)

const toast = useToast()

const saveReason = computed(() => {
  if (save.isPending.value) return undefined

  if (!loaded.value) return props.loadFailed ? 'The Workspace did not load' : 'Wait for the Workspace to load'

  return dirty.value ? undefined : 'Change a field first'
})

const failure = computed(() => {
  const error = save.error.value

  if (!error) return ''

  if (error instanceof BrowserRequestError && error.status === 409) return 'Another Workspace has this slug. Choose another.'

  if (error instanceof BrowserRequestError && error.status === 403) return 'Your role does not allow this change.'

  return 'The Workspace was not saved. Your changes are still here; try again.'
})

const submit = async () => {
  submitted.value = true

  if (edit.value?.ok !== true || Object.keys(edit.value.update).length === 0) return

  await save.mutateAsync(edit.value.update).then(
    () => {
      submitted.value = false
      toast.add({ title: 'Workspace saved', color: 'success', icon: 'i-lucide-check' })
    },
    () => undefined
  )
}
</script>

<template>
  <section id="workspace" class="kitman-settings-section" aria-labelledby="workspace-settings-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="workspace-settings-heading">Workspace</h2>
        <p>Your access: {{ roleLabel }}.</p>
      </div>
      <span v-if="!canChange" class="kitman-settings-explanation">Only admins can change workspace details.</span>
    </div>
    <UAlert
      v-if="loadFailed && !loaded"
      color="error"
      variant="subtle"
      icon="i-lucide-circle-alert"
      title="The Workspace did not load"
      description="Its details cannot be changed until it loads."
    >
      <template #actions>
        <UButton label="Retry" color="error" variant="soft" size="sm" @click="emit('retry')" />
      </template>
    </UAlert>
    <form class="grid max-w-xl gap-4" novalidate @submit.prevent="submit">
      <UFormField label="Name" name="name" required :error="errors.name">
        <UInput v-model="draft.name" :disabled="!editable" class="w-full" />
      </UFormField>
      <UFormField label="Slug" name="slug" required help="Names the Workspace in addresses and the CLI." :error="errors.slug">
        <UInput v-model="draft.slug" :disabled="!editable" autocapitalize="none" spellcheck="false" class="w-full" />
      </UFormField>
      <div class="flex items-start gap-4">
        <UAvatar :src="imagePreview(draft.logo)" :alt="draft.name.trim() || 'Workspace'" size="3xl" class="rounded-md" />
        <UFormField
          label="Logo"
          name="logo"
          hint="Optional"
          help="The http or https address of an image."
          :error="errors.logo"
          class="min-w-0 flex-1"
        >
          <UInput v-model="draft.logo" type="url" placeholder="https://" :disabled="!editable" class="w-full" />
        </UFormField>
      </div>
      <UAlert v-if="failure" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="failure" role="alert" />
      <div v-if="canChange" class="flex gap-2">
        <UButton
          type="submit"
          label="Save Workspace"
          :loading="save.isPending.value"
          :disabled="saveReason !== undefined"
          :title="saveReason"
        />
        <UButton
          label="Discard changes"
          color="neutral"
          variant="ghost"
          :disabled="!dirty || save.isPending.value"
          :title="save.isPending.value ? 'Wait for the Workspace to be saved' : dirty ? undefined : 'Nothing has changed'"
          @click="reset"
        />
      </div>
    </form>
  </section>
</template>
