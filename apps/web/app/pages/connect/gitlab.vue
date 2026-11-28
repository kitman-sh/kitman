<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'
import { onboardingPath } from '~~/shared/types/auth-session'
import { kitmanRequest } from '~/utils/browser-request'

const route = useRoute()

const config = useRuntimeConfig()

const error = ref('')

const query = (name: string) => (RuntimeType.isString(route.query[name]) ? route.query[name] : undefined)

onMounted(async () => {
  const state = query('state')
  const code = query('code')

  if (query('error') !== undefined || state === undefined || code === undefined) {
    error.value = 'GitLab did not authorize Kitman. Connect GitLab again from Kitman.'

    return
  }

  try {
    await kitmanRequest(
      'completeGitlabConnection',
      createKitmanClient(config.public.kitmanApiBaseUrl).completeGitlabConnection({ state, code })
    )

    await navigateTo(`${onboardingPath}?step=repositories`)
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : 'GitLab could not be connected.'
  }
})

useSeoMeta({ title: 'Connecting GitLab' })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page space-y-4">
        <header class="kitman-page-heading">
          <div><h1>Connecting GitLab</h1></div>
        </header>
        <template v-if="error">
          <UAlert role="alert" color="error" variant="soft" :title="error" />
          <UButton :to="`${onboardingPath}?step=connect`" label="Back to setup" color="neutral" variant="outline" />
        </template>
        <p v-else role="status">Finishing the connection…</p>
      </main>
    </template>
  </UDashboardPanel>
</template>
