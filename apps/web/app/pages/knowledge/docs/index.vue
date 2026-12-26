<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'
import { guideGroups } from '~/utils/guides'
import { hasRouteQueryChanges } from '~/utils/route-query'

definePageMeta({
  layout: 'dashboard',
})

useSeoMeta({
  title: 'Docs'
})

const groups = guideGroups()

const route = useRoute()

const router = useRouter()

const queryOf = () => (RuntimeType.isString(route.query.q) ? route.query.q : '')

const searchInput = ref(queryOf())

const search = refDebounced(searchInput, 200)

const found = computed(() => {
  const query = search.value.trim().toLocaleLowerCase()

  return groups.flatMap(group => {
    const guides = group.guides.filter(guide =>
      [group.title, guide.title, guide.description].some(text => text.toLocaleLowerCase().includes(query))
    )

    return guides.length === 0 ? [] : [{ title: group.title, guides }]
  })
})

const count = computed(() => found.value.reduce((sum, group) => sum + group.guides.length, 0))

watch(search, async value => {
  const next = value.trim() ? { q: value.trim() } : {}

  if (hasRouteQueryChanges(route.query, next)) await router.replace({ path: '/knowledge/docs', query: next })
})

watch(queryOf, query => {
  if (searchInput.value.trim() !== query) searchInput.value = query
})
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <div class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div>
            <h1>Docs</h1>
          </div>
          <div class="kitman-page-actions">
            <UButton to="/knowledge" icon="i-lucide-arrow-left" label="Knowledge" color="neutral" variant="ghost" />
          </div>
        </header>
        <ShellSectionTabs />

        <section class="kitman-context-controls" aria-label="Guide search">
          <div class="kitman-toolbar-controls">
            <UInput
              v-model="searchInput"
              icon="i-lucide-search"
              name="guide-search"
              autocomplete="off"
              placeholder="Search guides…"
              aria-label="Search guides"
              class="w-full sm:w-96"
            />
            <span class="text-sm text-muted">{{ count }} guide{{ count === 1 ? '' : 's' }}</span>
          </div>
        </section>

        <section v-for="group in found" :key="group.title" class="kitman-docs-group" :aria-label="group.title">
          <h2>{{ group.title }}</h2>
          <ul>
            <li v-for="guide in group.guides" :key="guide.path">
              <NuxtLink :to="`/knowledge/docs/${guide.path}`">
                <strong>{{ guide.title }}</strong>
                <span>{{ guide.description }}</span>
              </NuxtLink>
            </li>
          </ul>
        </section>

        <UAlert v-if="count === 0" color="neutral" variant="soft" icon="i-lucide-search-x" title="No guides match" description="Try fewer words, or search every section with kitman docs search." />
      </div>
    </template>
  </UDashboardPanel>
</template>
