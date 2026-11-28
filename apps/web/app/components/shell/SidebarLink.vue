<script setup lang="ts">
/** A sidebar entry; when the sidebar shows icons alone its label becomes a tooltip and stays its accessible name. */
defineProps<{ to: string; label: string; icon?: string; active?: boolean; collapsed: boolean }>()
</script>

<template>
  <UTooltip :text="label" :disabled="!collapsed" :content="{ side: 'right', sideOffset: 8 }">
    <NuxtLink :to="to" class="kitman-nav-item" :aria-current="active ? 'page' : undefined">
      <slot name="icon">
        <UIcon v-if="icon" :name="icon" class="kitman-nav-icon" aria-hidden="true" />
      </slot>
      <span class="kitman-nav-label">{{ label }}</span>
      <slot />
    </NuxtLink>
  </UTooltip>
</template>
