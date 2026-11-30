<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { ReleaseListItem } from '@kitman/core'
import { readValue, readView } from '~/utils/kitman-atoms'
import { comparisonChoices, contentsSummary, releaseComparisonAtom } from '~/utils/releases'
import ReleaseContents from './ReleaseContents.vue'

const props = defineProps<{ workspaceId: string; from: string; to: string; listed: readonly ReleaseListItem[] }>()

const emit = defineEmits<{ choose: [key: 'from' | 'to', value: string] }>()

const comparison = useAtomValue(() => releaseComparisonAtom(`${props.workspaceId}/${props.from}/${props.to}`))

const view = computed(() => readView(comparison.value))

const choices = computed(() => {
  const compared = readValue(view.value)

  return comparisonChoices(props.listed, compared === undefined ? [] : [compared.from, compared.to])
})
</script>

<template>
  <div class="flex flex-wrap items-center gap-2">
    <USelect :model-value="from" :items="choices" aria-label="From Release" class="w-40" @update:model-value="value => emit('choose', 'from', String(value))" />
    <span class="text-sm text-muted">to</span>
    <USelect :model-value="to" :items="choices" aria-label="To Release" class="w-40" @update:model-value="value => emit('choose', 'to', String(value))" />
  </div>
  <USkeleton v-if="view.state === 'loading'" class="h-16" />
  <p v-else-if="view.state === 'failed'" class="text-sm text-error" role="alert">{{ view.message }}</p>
  <div v-else class="grid gap-2" aria-live="polite">
    <p class="text-sm">{{ view.value.to.tag }} since {{ view.value.from.tag }}: {{ contentsSummary(view.value.changeRequests) }}</p>
    <p v-if="view.value.incomplete" class="text-sm text-muted">Kitman has not read every Release between them, or cannot link one to the other, so some may be missing or extra.</p>
    <ReleaseContents :change-requests="view.value.changeRequests" :label="`${view.value.to.tag} since ${view.value.from.tag}`" />
  </div>
</template>
