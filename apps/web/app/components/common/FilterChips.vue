<script setup lang="ts" generic="T extends string | number, I extends FilterChip<T> = FilterChip<T>">
import type { VNode } from 'vue'

export interface FilterChip<V> {
  readonly value: V
  readonly label: string
  readonly count?: number
  readonly icon?: string
  readonly disabled?: boolean
}

const props = defineProps<{
  /** The group's accessible name, shown beside the chips with `visibleLabel`. */
  label: string
  items: readonly I[]
  visibleLabel?: boolean
}>()

const model = defineModel<T>({ required: true })

defineSlots<{ label?: (props: { item: I }) => VNode[] }>()

const labelId = useId()
</script>

<template>
  <div
    class="kitman-filter-chips"
    role="group"
    :aria-label="props.visibleLabel ? undefined : props.label"
    :aria-labelledby="props.visibleLabel ? labelId : undefined"
  >
    <span v-if="props.visibleLabel" :id="labelId" class="kitman-filter-chips-label">{{ props.label }}</span>
    <button
      v-for="item in props.items"
      :key="item.value"
      type="button"
      class="kitman-filter-chip"
      :aria-pressed="model === item.value"
      :disabled="item.disabled"
      @click="model = item.value"
    >
      <UIcon v-if="item.icon" :name="item.icon" class="size-3.5" /><slot name="label" :item="item">{{
        item.label
      }}</slot><span v-if="item.count !== undefined" class="kitman-filter-chip-count">{{ item.count }}</span>
    </button>
  </div>
</template>
