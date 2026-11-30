<script setup lang="ts">
import type { ActivityActor } from '~/utils/task-view'

defineProps<{ actor: ActivityActor }>()
</script>

<template>
  <NuxtLink v-if="actor.to" :to="actor.to" class="font-medium text-default underline underline-offset-2">{{ actor.label }}</NuxtLink>
  <span v-else class="font-medium text-default">{{ actor.label }}</span>
</template>
