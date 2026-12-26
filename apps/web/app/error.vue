<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'

import type { NuxtError } from '#app'
import { computed } from 'vue'

const props = defineProps<{
  error: NuxtError
}>()

const isGuideNotFound = computed(() =>
  (props.error.statusCode === 404) &&
  (RuntimeType.isObject(props.error.data) && props.error.data !== null && 'kind' in props.error.data
    ? props.error.data.kind === 'guide-not-found'
    : false)
)

useHead({
  htmlAttrs: {
    lang: 'en'
  }
})

useSeoMeta({
  title: 'Page unavailable',
  description: 'Kitman could not render this page.'
})
</script>

<template>
  <UApp>
    <KitmanSprite />
    <main class="kitman-auth-shell kitman-lost">
      <section class="kitman-lost-card">
        <CommonKitman class="kitman-lost-dog wag-slow blink" ground="var(--kitman-field)" />
        <KitmanWordmark :height="26" />
        <template v-if="isGuideNotFound">
          <div class="grid gap-2">
            <h1 class="text-title text-highlighted">Guide not found<BallDot /></h1>
            <p class="text-muted">
              The requested documentation guide is unavailable. Return to docs to continue with a readable guide.
            </p>
          </div>
          <UButton icon="i-lucide-arrow-left" label="Back to docs" to="/knowledge/docs" class="justify-self-start" />
        </template>
        <template v-else>
          <UError
            :error="props.error"
            :ui="{ root: 'min-h-0 items-start text-start', statusMessage: 'text-title sm:text-title wrap-anywhere', message: 'text-base' }"
          />
          <UButton icon="i-lucide-inbox" label="Back to the Inbox" to="/inbox" color="neutral" variant="outline" class="justify-self-start" />
        </template>
      </section>
    </main>
  </UApp>
</template>
