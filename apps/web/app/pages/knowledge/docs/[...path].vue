<script setup lang="ts">
import { Markdown } from '@comark/vue'
import MarkdownLink from '~/components/MarkdownLink.vue'
import { guideAt } from '~/utils/guides'

const components = { a: MarkdownLink }

const route = useRoute()

const path = computed(() => [route.params.path ?? []].flat().join('/'))

const { data: guide, status } = await useAsyncData(
  () => `guide:${path.value}`,
  () => guideAt(path.value)
)

const notFoundError = () =>
  createError({
    statusCode: 404,
    statusMessage: 'Guide not found',
    data: {
      kind: 'guide-not-found',
      slug: path.value
    }
  })

if (!guide.value) {
  throw notFoundError()
}

watch([status, guide], ([currentStatus, value]) => {
  if (currentStatus === 'success' && !value) {
    showError(notFoundError())
  }
})

definePageMeta({
  layout: 'dashboard',
})

useSeoMeta({
  title: () => guide.value?.title ?? 'Docs'
})
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <div v-if="guide" class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div>
            <h1>{{ guide.title }}</h1>
            <p v-if="guide.description">{{ guide.description }}</p>
          </div>
          <div class="kitman-page-actions">
            <UButton
              to="/knowledge/docs"
              icon="i-lucide-arrow-left"
              label="All guides"
              color="neutral"
              variant="ghost"
            />
          </div>
        </header>
        <ShellSectionTabs />

        <article class="kitman-guide" :aria-label="`${guide.title} guide content`">
          <Markdown :key="path" :value="guide.body" :components="components" />
        </article>
      </div>
    </template>
  </UDashboardPanel>
</template>
