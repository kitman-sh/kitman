<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'

export interface Crumb {
  readonly label: string
  /** Omitted on the current page, the last crumb. */
  readonly to?: RouteLocationRaw
}

const props = defineProps<{ items: readonly Crumb[] }>()
</script>

<template>
  <nav class="kitman-crumbs" aria-label="Breadcrumb">
    <ol>
      <li v-for="(item, index) in props.items" :key="index">
        <UIcon v-if="index > 0" name="i-lucide-chevron-right" class="kitman-crumb-separator" aria-hidden="true" />
        <NuxtLink v-if="item.to" :to="item.to">{{ item.label }}</NuxtLink>
        <span v-else aria-current="page">{{ item.label }}</span>
      </li>
    </ol>
  </nav>
</template>
