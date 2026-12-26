<script setup lang="ts">
defineOptions({ inheritAttrs: false })

const props = defineProps<{ readonly href?: string }>()

const address = useAppAddress()
</script>

<!-- A link in text people and agents write, which names the app's pages by their path, such as /runs/1. -->
<template>
  <a v-bind="$attrs" :href="props.href === undefined ? undefined : address.href(props.href)"><slot /></a>
</template>
