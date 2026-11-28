<script setup lang="ts">
import type { RunFileLinks } from '~/utils/run-file-links'
import type { ShownFile } from '~/utils/run-files'

const props = defineProps<{ readonly file: ShownFile; readonly links: Pick<RunFileLinks, 'view'> }>()

const url = ref<string>()

let renewed = false

const media = computed(() => props.file.status === 'available' && (props.file.kind === 'image' || props.file.kind === 'video'))

watch(
  () => (media.value ? props.file.id : undefined),
  async id => {
    url.value = undefined
    renewed = false

    if (id !== undefined) url.value = await props.links.view(id).catch(() => undefined)
  },
  { immediate: true }
)

async function failed() {
  if (renewed) return
  renewed = true
  url.value = await props.links.view(props.file.id, { renew: true }).catch(() => undefined)
}

const icons = {
  image: 'i-lucide-image',
  video: 'i-lucide-video',
  html: 'i-lucide-app-window',
  text: 'i-lucide-file-text',
  other: 'i-lucide-file-archive'
} as const satisfies Record<ShownFile['kind'], string>

const badges = { html: 'Preview', text: 'Log', other: 'File' } as const
</script>

<template>
  <span :class="['kitman-file-thumb', `is-${file.kind}`]" aria-hidden="true">
    <img v-if="file.kind === 'image' && url" :src="url" alt="" loading="lazy" @error="failed">
    <template v-else-if="file.kind === 'video' && url">
      <video :src="`${url}#t=0.1`" preload="metadata" muted playsinline tabindex="-1" @error="failed" />
      <span class="kitman-file-thumb-play"><UIcon name="i-lucide-play" /></span>
    </template>
    <UIcon v-else :name="icons[file.kind]" class="kitman-file-thumb-icon" />
    <span v-if="file.kind === 'html' || file.kind === 'text' || file.kind === 'other'" class="kitman-file-thumb-badge">
      {{ badges[file.kind] }}
    </span>
  </span>
</template>
