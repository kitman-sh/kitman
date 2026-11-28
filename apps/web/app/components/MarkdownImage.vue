<script setup lang="ts">
defineOptions({ inheritAttrs: false })

defineProps<{ readonly alt?: string }>()
</script>

<!-- Shows an image as its alt text: loading it would send the viewer's browser to a URL anyone who wrote the text chose. -->
<template>
  <span>{{ alt }}</span>
</template>
