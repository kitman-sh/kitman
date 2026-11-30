<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'

defineProps<{ labels: TeamTask['labels'] }>()
</script>

<template>
  <ul v-if="labels.length > 0" class="kitman-label-chips" aria-label="Labels">
    <li v-for="label in labels" :key="label.id" class="kitman-label-chip">
      <span class="kitman-label-dot" :style="{ background: label.color }" /><span class="truncate">{{ label.name }}</span>
    </li>
  </ul>
</template>
