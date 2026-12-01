<script setup lang="ts">
defineProps<{ readonly at: string | undefined; readonly ready: boolean }>()
</script>

<template>
  <span v-if="at" class="kitman-resource-fact">Last run <strong><CommonTimestamp :at="at" /></strong></span>
  <span v-else-if="ready" class="kitman-resource-fact">Not run yet</span>
</template>
