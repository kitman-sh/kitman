<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'
import { onboardingPath } from '~~/shared/types/auth-session'
import { kitmanRequest } from '~/utils/browser-request'

const route = useRoute()

const config = useRuntimeConfig()

const error = ref('')

const query = (name: string) => (RuntimeType.isString(route.query[name]) ? route.query[name] : undefined)

const requested = query('setup_action') === 'request'

onMounted(async () => {
  if (requested) return

  const installationId = query('installation_id')
  const state = query('state')
  const code = query('code')

  // GitHub returns here without a state after the person changes, on GitHub, which repositories the App reaches.
  if (query('setup_action') === 'update' && state === undefined) {
    await navigateTo(`${onboardingPath}?step=repositories`)

    return
  }

  try {
    await kitmanRequest(
      'completeGithubConnection',
      createKitmanClient(config.public.kitmanApiBaseUrl).completeGithubConnection({
        installationId: installationId ?? '',
        ...(state === undefined ? undefined : { state }),
        ...(code === undefined ? undefined : { code })
      })
    )

    await navigateTo(`${onboardingPath}?step=repositories`)
  } catch (failure) {
    error.value =
      installationId === undefined
        ? 'GitHub did not say which installation to connect. Connect GitHub again from Kitman.'
        : failure instanceof Error
          ? failure.message
          : 'GitHub could not be connected.'
  }
})

useSeoMeta({ title: 'Connecting GitHub' })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page space-y-4">
        <header class="kitman-page-heading">
          <div><h1>Connecting GitHub</h1></div>
        </header>
        <p v-if="requested">
          An owner of that GitHub organization has to approve the installation. Kitman connects once they have.
        </p>
        <template v-else-if="error">
          <UAlert role="alert" color="error" variant="soft" :title="error" />
          <UButton :to="`${onboardingPath}?step=connect`" label="Back to setup" color="neutral" variant="outline" />
        </template>
        <p v-else role="status">Finishing the connection…</p>
      </main>
    </template>
  </UDashboardPanel>
</template>
