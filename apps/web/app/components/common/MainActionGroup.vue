<script setup lang="ts">
const props = defineProps<{ readonly own?: boolean }>()

provideMainActionGroup({ own: props.own })
</script>

<template>
  <slot />
</template>
