<script setup lang="ts">
import { kitmanRequest } from '../utils/browser-request'

const emit = defineEmits<{ created: [] }>()

const config = useRuntimeConfig()

const queryClient = useQueryClient()

const contextSwitcher = useTeamContextSwitcher()

const name = ref('')

const pending = ref(false)

const failure = ref('')

async function create() {
  if (name.value.trim().length === 0) return

  pending.value = true
  failure.value = ''

  try {
    const workspace = await kitmanRequest(
      'createWorkspace',
      createKitmanClient(config.public.kitmanApiBaseUrl).createWorkspace({ name: name.value.trim() })
    )

    await queryClient.invalidateQueries({ queryKey: ['kitman', 'scope-directory', 'workspaces'] })
    await contextSwitcher.switchWorkspace(workspace.id)
    emit('created')
    await navigateTo('/')
  } catch {
    failure.value = 'The Workspace could not be created. Try again.'
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <form class="mt-4 flex max-w-md flex-col gap-2 sm:flex-row" @submit.prevent="create">
    <UInput
      v-model="name"
      aria-label="Workspace name"
      placeholder="Workspace name"
      maxlength="120"
      required
      class="flex-1"
    />
    <UButton
      type="submit"
      label="Create Workspace"
      icon="i-lucide-plus"
      :loading="pending"
      :disabled="name.trim().length === 0"
      :title="name.trim().length === 0 ? 'Name the Workspace first' : undefined"
    />
  </form>
  <p v-if="failure" role="alert" class="mt-2 text-sm text-error">
    {{ failure }}
  </p>
</template>
