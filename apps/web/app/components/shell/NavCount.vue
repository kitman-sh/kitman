<script setup lang="ts">
const props = defineProps<{ count: number; noun: string }>()

const shown = computed(() => (props.count > 99 ? '99+' : String(props.count)))
</script>

<template>
  <span v-if="count > 0" class="kitman-nav-count">
    <span aria-hidden="true">{{ shown }}</span>
    <span class="sr-only">, {{ count }} {{ noun }}</span>
  </span>
</template>
