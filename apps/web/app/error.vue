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
    <main class="flex min-h-dvh items-center justify-center bg-muted p-6">
      <section class="w-full max-w-xl rounded-xl border border-muted bg-default p-6 sm:p-8">
        <template v-if="isGuideNotFound">
          <div class="mb-2 text-sm font-semibold uppercase tracking-wide text-muted">
            Knowledge
          </div>
          <h1 class="text-2xl font-semibold text-highlighted">
            Guide not found
          </h1>
          <p class="mt-2 text-sm text-muted">
            The requested documentation guide is unavailable. Return to docs to continue with a readable guide.
          </p>
            <UButton
              class="mt-6"
              icon="i-lucide-arrow-left"
              label="Back to docs"
              to="/knowledge/docs"
            />
        </template>
        <template v-else>
          <div class="mb-6 flex items-center gap-3">
            <div class="kitman-brand-mark" aria-hidden="true">K</div>
            <div>
              <p class="font-bold tracking-[-0.02em] text-highlighted">Kitman</p>
              <p class="text-xs text-muted">Recovery starts with a clear state.</p>
            </div>
          </div>
          <UError :error="props.error" />
          <UButton
            class="mt-6"
            icon="i-lucide-inbox"
            label="Back to the Inbox"
            to="/inbox"
          />
        </template>
      </section>
    </main>
  </UApp>
</template>
