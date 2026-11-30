<script setup lang="ts">
import { deliveryChips, deliveryIcon, type TaskDelivery } from '~/utils/task-delivery'

defineProps<{ delivery: TaskDelivery }>()
</script>

<template>
  <span class="kitman-task-deliveries" :data-task-delivery="delivery.status">
    <span
      v-for="chip in deliveryChips(delivery)"
      :key="chip.id"
      class="kitman-label-chip"
      :data-change-delivery="chip.status"
    >
      <UIcon :name="deliveryIcon(chip.status === 'reverted')" class="size-3 shrink-0" aria-hidden="true" />
      <span>{{ chip.words }}</span>
    </span>
  </span>
</template>
