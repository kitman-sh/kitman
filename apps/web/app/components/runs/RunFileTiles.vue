<script setup lang="ts">
import { formatBytes, runFileTryWords } from '@kitman/core/browser'
import type { RunFileLinks } from '~/utils/run-file-links'
import { runFileMakers, type ShownFile } from '~/utils/run-files'

const props = defineProps<{
  readonly files: readonly ShownFile[]
  readonly walkthrough: readonly ShownFile[]
  readonly links: Pick<RunFileLinks, 'view' | 'prefetch'>
}>()

const emit = defineEmits<{ open: [id: string, walkthrough: boolean] }>()

watch(
  () => props.files.filter(file => file.status === 'available' && (file.kind === 'image' || file.kind === 'video')).map(file => file.id),
  ids => {
    if (ids.length) void props.links.prefetch(ids)
  },
  { immediate: true }
)

const stateIcons = { uploading: 'i-lucide-upload', 'not-kept': 'i-lucide-triangle-alert', gone: 'i-lucide-trash-2' } as const
</script>

<template>
  <div class="kitman-file-group-body">
    <button
      v-if="walkthrough[0]"
      type="button"
      class="kitman-file-walk"
      :data-run-file="`walk:${walkthrough[0].id}`"
      @click="emit('open', walkthrough[0].id, true)"
    >
      <span class="kitman-file-walk-strip" aria-hidden="true">
        <RunsRunFileThumb v-for="shot in walkthrough" :key="shot.id" :file="shot" :links="links" />
      </span>
      <span class="min-w-0 flex-1">
        <strong>Walkthrough</strong>
        <span class="block text-xs text-muted">{{ walkthrough.length }} captioned screenshots, in the order they were kept</span>
      </span>
      <UIcon name="i-lucide-play" class="size-5" />
    </button>
    <ul class="kitman-file-tiles">
      <li v-for="file in files" :key="file.id">
        <button
          v-if="file.state.tone === 'kept'"
          type="button"
          class="kitman-file-tile"
          :data-run-file="file.id"
          :aria-label="`Open ${file.label}`"
          @click="emit('open', file.id, false)"
        >
          <RunsRunFileThumb :file="file" :links="links" />
          <span class="kitman-file-tile-meta">
            <span class="kitman-file-tile-name">{{ file.name }}</span>
            <span class="kitman-file-tile-sub">
              <span :class="['kitman-file-maker', `is-${file.madeBy}`]">{{ runFileMakers[file.madeBy].short }}</span>
              <span>{{ formatBytes(file.byteSize) }}</span>
              <span v-for="words in runFileTryWords(file)" :key="words">{{ words }}</span>
            </span>
          </span>
        </button>
        <div v-else :class="['kitman-file-tile', 'is-state', `is-${file.state.tone}`]" role="group" :aria-label="`${file.name}, ${file.state.line}`">
          <span class="kitman-file-thumb" aria-hidden="true">
            <UIcon :name="stateIcons[file.state.tone]" class="kitman-file-thumb-icon" />
            <span v-if="file.state.tone === 'uploading'" class="kitman-file-upbar" />
          </span>
          <span class="kitman-file-tile-meta">
            <span class="kitman-file-tile-name">{{ file.name }}</span>
            <span class="kitman-file-tile-line" :title="file.state.exact">{{ file.state.line }}</span>
            <span v-if="file.state.why" class="kitman-file-tile-why">{{ file.state.why }}</span>
          </span>
        </div>
      </li>
    </ul>
  </div>
</template>
