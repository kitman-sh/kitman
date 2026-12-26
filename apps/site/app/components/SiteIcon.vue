<script lang="ts">
const icons = {
  arrow: 'M4 12h15M13 6l6 6-6 6',
  back: 'M15 5l-7 7 7 7',
  check: 'M4.5 12.8l5 5L19.5 7',
  chevron: 'M9 5l7 7-7 7',
  copy: 'M9 9h9a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2zM5 15a2 2 0 0 1-1-1.7V6a2 2 0 0 1 2-2h7.3A2 2 0 0 1 15 5',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  menu: 'M3.5 7.5h17M3.5 16.5h17',
  minus: 'M6 12h12',
  close: 'M6 6l12 12M18 6L6 18',
  play: 'M7 4.6v14.8a1 1 0 0 0 1.5.9l12-7.4a1 1 0 0 0 0-1.8l-12-7.4a1 1 0 0 0-1.5.9z',
  search: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5L20.5 20.5'
} as const

export type IconName = keyof typeof icons
</script>

<script setup lang="ts">
const { name, size = 18, weight = 2.8 } = defineProps<{
  readonly name: IconName
  readonly size?: number
  readonly weight?: number
}>()
</script>

<template>
  <svg class="icon" viewBox="0 0 24 24" :width="size" :height="size" aria-hidden="true">
    <path
      :d="icons[name]"
      :fill="name === 'play' ? 'currentColor' : 'none'"
      stroke="currentColor"
      :stroke-width="weight"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
</template>

<style scoped>
.icon {
  flex: none;
}
</style>
