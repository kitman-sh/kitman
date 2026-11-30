<script setup lang="ts">
const newWork = useNewWork()

const variant = useMainActionVariant(true, 1)
</script>

<template>
  <UButton icon="i-lucide-play" label="New run" :variant="variant" @click="newWork = { what: 'run' }" />
</template>
