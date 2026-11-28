<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'

defineProps<{ type: Pick<TeamTask['type'], 'name' | 'color'> }>()
</script>

<template>
  <span class="kitman-label-chip"><span class="kitman-label-dot" :style="{ background: type.color }" />{{ type.name }}</span>
</template>
