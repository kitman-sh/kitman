<script setup lang="ts">
import { kitmanTimestamp } from '~~/shared/types/date-format'

const { at, dateOnly = false } = defineProps<{
  readonly at: Date | string | number | null | undefined
  readonly dateOnly?: boolean
}>()

const now = useNow({ interval: 60_000 })

const shown = computed(() => kitmanTimestamp(at, { now: now.value, style: dateOnly ? 'date' : 'dateTime' }))
</script>

<template>
  <time class="whitespace-nowrap" :datetime="shown.datetime" :title="shown.exact">{{ shown.label }}</time>
</template>
