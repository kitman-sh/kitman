<script setup lang="ts">
/**
 * A sidebar entry; its label, or its `summary` when it has more to say than its label, becomes a tooltip when the
 * sidebar shows icons alone or the label is cut short, and stays its accessible name.
 */
const props = defineProps<{
  to: string
  label: string
  summary?: string
  icon?: string
  active?: boolean
  collapsed: boolean
}>()

const labelElement = useTemplateRef<HTMLElement>('labelElement')

const { truncated, measure } = useTruncated(labelElement, () => props.label)
</script>

<template>
  <UTooltip :text="summary ?? label" :disabled="!collapsed && !truncated" :content="{ side: 'right', sideOffset: 8 }">
    <NuxtLink
      :to="to"
      class="kitman-nav-item"
      :aria-current="active ? 'page' : undefined"
      :aria-label="summary"
      @pointerenter="measure"
      @focus="measure"
    >
      <slot name="icon">
        <UIcon v-if="icon" :name="icon" class="kitman-nav-icon" aria-hidden="true" />
      </slot>
      <span ref="labelElement" class="kitman-nav-label">{{ label }}</span>
      <slot />
    </NuxtLink>
  </UTooltip>
</template>
