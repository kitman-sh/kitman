<script setup lang="ts">
import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer, kitmanServerApiLayer } from './utils/kitman-atoms'
import { themeColorForMode } from './utils/theme-color'
import { pushApi, pushWorkerUrl, replaceRootWorker } from './utils/push-devices'

const apiBaseUrl = useKitmanApiBaseUrl()

const { baseURL } = useRuntimeConfig().app

const address = useAppAddress()

const registry = AtomRegistry.make({
  initialValues: [
    [kitmanRuntime.layer, kitmanRuntimeLayer(import.meta.server ? kitmanServerApiLayer : kitmanApiLayer(apiBaseUrl))]
  ]
})

provide(registryKey, registry)

if (import.meta.server) {
  useNuxtApp().hook('app:rendered', () => {
    registry.dispose()
  })
}

// The worker shows push notifications, and lets the app be installed.
onMounted(async () => {
  try {
    const worker = await navigator.serviceWorker?.register(pushWorkerUrl(apiBaseUrl, baseURL))

    if (worker !== undefined) await replaceRootWorker(worker, pushApi(apiBaseUrl))
  } catch (error) {
    console.warn('The push notification worker did not register.', error)
  }
})

const colorMode = useColorMode()

const color = computed(() => themeColorForMode(colorMode.value))

useHead({
  meta: [
    { charset: 'utf-8' },
    { name: 'viewport', content: 'width=device-width, initial-scale=1' },
    { key: 'theme-color', name: 'theme-color', content: color }
  ],
  link: [
    { rel: 'icon', href: address.href('/favicon.ico'), sizes: '32x32' },
    { key: 'icon', rel: 'icon', type: 'image/svg+xml', href: address.href('/favicon.svg') },
    // Installable as an app, which is how a phone receives push notifications.
    // Sent with cookies: behind Cloudflare Access, a cookieless fetch is redirected to its login and fails CORS.
    { rel: 'manifest', href: address.href('/manifest.webmanifest'), crossorigin: 'use-credentials' },
    { rel: 'apple-touch-icon', href: address.href('/icons/kitman-180.png') }
  ],
  htmlAttrs: {
    lang: 'en'
  }
})

useSeoMeta({
  titleTemplate: title => title ? `${title} - Kitman` : 'Kitman',
  description: 'The live workbench for human-agent software teams.',
  twitterCard: 'summary'
})
</script>

<template>
  <UApp>
    <KitmanSprite />
    <NuxtLoadingIndicator />

    <NuxtLayout>
      <NuxtPage />
    </NuxtLayout>
  </UApp>
</template>
