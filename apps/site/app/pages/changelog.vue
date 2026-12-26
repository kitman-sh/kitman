<script setup lang="ts">
import type { Changelog } from '#shared/releases'
import { site } from '#shared/site'

usePage({
  title: 'Changelog',
  description: 'What changed in Kitman, version by version, from the notes of each release.'
})

useHead({
  link: [{ rel: 'alternate', type: 'application/atom+xml', title: 'Kitman changelog', href: `${site.url}/changelog.xml` }]
})

const { data: changelog } = await useAsyncData('changelog', () => $fetch<Changelog>('/_releases'))

/** The page is as old as the site's last build, so it asks whether there is more. */
onMounted(async () => {
  try {
    changelog.value = await $fetch<Changelog>('/_releases')
  } catch {
    // What it was built with is still true.
  }
})
</script>

<template>
  <div v-if="changelog">
    <ChangelogBalls :versions="changelog.versions" :releases="changelog.releases" />
    <ChangelogReleases :changelog="changelog" />
  </div>
</template>
