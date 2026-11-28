<script setup lang="ts">
import type { OperationalStatePresentation } from '~~/shared/types/operational-ui'

const props = defineProps<{
  state: OperationalStatePresentation
}>()
</script>

<template>
  <section class="kitman-operational-state" :data-tone="props.state.tone" role="status">
    <UIcon :name="props.state.icon" class="kitman-operational-state__icon" aria-hidden="true" />
    <div class="min-w-0">
      <h2 class="kitman-operational-state__title">{{ props.state.title }}</h2>
      <p>{{ props.state.condition }}</p>
      <UButton
        v-if="props.state.actionLabel && props.state.actionTo"
        class="mt-3"
        size="sm"
        variant="ghost"
        :color="props.state.tone"
        :label="props.state.actionLabel"
        :to="props.state.actionTo"
      />
    </div>
  </section>
</template>
