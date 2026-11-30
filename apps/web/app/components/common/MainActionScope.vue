<script setup lang="ts">
const props = defineProps<{ readonly taken: boolean }>()

provideMainAction(() => props.taken)
</script>

<template>
  <slot />
</template>
