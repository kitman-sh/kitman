<script setup lang="ts">
import { sectionTabsAt } from '~~/shared/types/route-contract'

const route = useRoute()

const section = computed(() => sectionTabsAt(route.path, route.query))
</script>

<template>
  <CommonPageTabs v-if="section.tabs.length > 0" :label="`${section.section} sections`" :links="section.tabs" />
</template>
