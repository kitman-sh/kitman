<script setup lang="ts">
import { Markdown } from '@comark/vue'
import * as RuntimeType from '@kitman/core/runtime-type'
import { parseFrontmatter } from 'comark'

const route = useRoute()

const slug = computed(() => String(route.params.slug ?? ''))

const guideFiles: Partial<Record<string, string>> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../../../../content/docs/*.md', { query: '?raw', import: 'default', eager: true })
  ).map(([file, markdown]) => [file.slice(file.lastIndexOf('/') + 1, -'.md'.length), markdown])
)

const guide = computed(() => {
  const markdown = guideFiles[slug.value]

  if (markdown === undefined) return undefined

  const { content, data } = parseFrontmatter(markdown)

  return {
    title: String(data.title ?? slug.value),
    description: RuntimeType.isString(data.description) ? data.description : undefined,
    // The guides link each other under /docs; here they live under /knowledge/docs.
    body: content.replace(/^# .*\n/mu, '').replaceAll('](/docs', '](/knowledge/docs')
  }
})

if (!guide.value) {
  throw createError({
    statusCode: 404,
    statusMessage: 'Guide not found',
    data: {
      kind: 'guide-not-found',
      slug: slug.value
    }
  })
}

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
              label="All Guides"
              color="neutral"
              variant="ghost"
            />
          </div>
        </header>
        <ShellSectionTabs />

        <article class="kitman-guide" :aria-label="`${guide.title} guide content`">
          <Markdown :value="guide.body" />
        </article>
      </div>
    </template>
  </UDashboardPanel>
</template>
