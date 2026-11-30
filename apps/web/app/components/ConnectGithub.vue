<script setup lang="ts">
import { kitmanRequest } from '~/utils/browser-request'

const { label = 'Connect GitHub' } = defineProps<{ label?: string }>()

const config = useRuntimeConfig()

const workspaceId = useSelectedWorkspaceId()

const variant = useMainActionVariant()

const starting = ref(false)

const error = ref('')

async function connect() {
  starting.value = true
  error.value = ''

  try {
    const started = await kitmanRequest(
      'startGithubConnection',
      createKitmanClient(config.public.kitmanApiBaseUrl).startGithubConnection(workspaceId.value)
    )

    window.location.assign(started.url)
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : 'GitHub could not be connected.'
    starting.value = false
  }
}
</script>

<template>
  <span class="inline-flex flex-col gap-1">
    <UButton :label="label" icon="i-lucide-github" :variant="variant" :loading="starting" @click="connect" />
    <span v-if="error" role="alert" class="text-sm text-error">{{ error }}</span>
  </span>
</template>
