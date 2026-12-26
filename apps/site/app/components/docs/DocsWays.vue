<script setup lang="ts">
import { ways } from '#shared/docs'

/** The same step on the web, in a terminal and through an agent. The reader sees the one they picked. */
defineSlots<{ web: () => void; terminal: () => void; agent: () => void }>()
</script>

<template>
  <div>
    <div v-for="{ id } in ways" :key="id" :class="['way', `way-${id}`]"><slot :name="id" /></div>
  </div>
</template>
