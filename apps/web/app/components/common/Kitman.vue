<script setup lang="ts">
/**
 * Kitman on the app's own surfaces: its ink coat by day and its golden one in the dark. Its size is its CSS width, and
 * `class` its pose, from the brand's `dog.css`.
 */
defineOptions({ inheritAttrs: false })

const { asleep = false, holds = false, ground = 'var(--kitman-canvas)' } = defineProps<{
  asleep?: boolean
  /** The ball is in its mouth: something needs you. */
  holds?: boolean
  /** The colour it stands on. */
  ground?: string
}>()

const ball = computed(() => (holds ? 'var(--ball)' : ''))
</script>

<template>
  <KitmanDog v-bind="$attrs" class="kitman-by-day" :ground="ground" tip="var(--butter)" :ball="ball" :asleep="asleep" />
  <KitmanDog v-bind="$attrs" class="kitman-by-night" :ground="ground" night :ball="ball" :asleep="asleep" />
</template>
