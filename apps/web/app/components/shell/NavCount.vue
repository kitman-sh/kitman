<script setup lang="ts">
const props = defineProps<{ count: number; noun: string; ball?: boolean }>()

const shown = computed(() => (props.count > 99 ? '99+' : String(props.count)))
</script>

<template>
  <span v-if="count > 0" class="kitman-nav-count" :class="{ 'kitman-nav-count-ball': ball }">
    <span aria-hidden="true">{{ shown }}</span>
    <span class="sr-only">, {{ count }} {{ noun }}</span>
  </span>
</template>
