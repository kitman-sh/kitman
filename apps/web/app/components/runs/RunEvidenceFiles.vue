<script setup lang="ts">
import type { RunEvidence } from '@kitman/core'
import { formatBytes } from '@kitman/core/browser'
import { reviewFilesView } from '~/utils/run-file-review'
import { runFileMakers, walkthroughOf, type ShownFile } from '~/utils/run-files'

const props = defineProps<{
  readonly runId: string
  readonly workspaceId: string
  readonly teamId?: string
  readonly checks: readonly RunEvidence[]
}>()

const { list, view, links, storage, said, remove } = useRunFiles({
  runId: () => props.runId,
  workspaceId: () => props.workspaceId,
  teamId: () => props.teamId
})

const files = computed(() => {
  const read = view.value

  return read.state === 'ready' || read.state === 'stale'
    ? reviewFilesView(read.value, { checks: props.checks, storage: storage.value })
    : undefined
})

const onScreenOrKept = computed(
  () => files.value?.state === 'files' && (files.value.compare !== undefined || files.value.onScreen.length > 0 || files.value.kept.length > 0)
)

const recordedOrMissing = computed(
  () => files.value?.state === 'files' && (files.value.recorded.length > 0 || files.value.missing.length > 0)
)

const walkthrough = computed(() => (files.value?.state === 'files' ? walkthroughOf(files.value.onScreen) : []))

const viewing = ref<{ readonly id: string; readonly files: readonly ShownFile[]; readonly walkthrough: boolean }>()

const viewerOpen = computed({
  get: () => viewing.value !== undefined,
  set: value => {
    if (!value) viewing.value = undefined
  }
})

const open = (id: string, among: readonly ShownFile[], walk = false) => {
  viewing.value = { id, files: walk ? walkthrough.value : among, walkthrough: walk }
}
</script>

<template>
  <section class="kitman-evidence-files" aria-labelledby="run-evidence-files-heading">
    <h2 id="run-evidence-files-heading" class="text-base font-semibold text-highlighted">What changed on screen</h2>
    <USkeleton v-if="view.state === 'loading'" class="kitman-evidence-files-skeleton" />
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Couldn’t load this Run’s files"
      :description="`${view.message} The checks above are unaffected.`"
      role="alert"
      :actions="[{ label: 'Retry', icon: 'i-lucide-refresh-cw', color: 'neutral', variant: 'outline', onClick: () => void list.refetch() }]"
    />
    <div v-else-if="files?.state === 'locked'" class="kitman-file-lock">
      <UIcon name="i-lucide-lock" class="size-6" />
      <strong>{{ files.title }}</strong>
      <p class="text-sm text-muted">{{ files.detail }}</p>
    </div>
    <div v-else-if="files?.state === 'empty'" class="kitman-file-empty">
      <UIcon name="i-lucide-image" class="size-7" />
      <strong>{{ files.title }}</strong>
      <p class="text-sm text-muted">{{ files.detail }}</p>
    </div>
    <div v-else-if="files?.state === 'files'" :class="['kitman-evidence-files-grid', { 'is-split': onScreenOrKept && recordedOrMissing }]">
      <div v-if="onScreenOrKept" class="kitman-evidence-files-main">
        <template v-if="files.compare">
          <RunsRunFileCompare :images="files.compare.images" :pair="files.compare.pair" :links="links" />
        </template>
        <section v-if="files.onScreen.length" class="kitman-file-group" aria-labelledby="run-evidence-on-screen">
          <header>
            <h3 id="run-evidence-on-screen">On screen</h3>
            <span class="text-xs text-muted">{{ runFileMakers.agent.label }}: a claim. Kitman checked only the bytes.</span>
          </header>
          <RunsRunFileTiles
            :files="files.onScreen"
            :walkthrough="walkthrough"
            :links="links"
            @open="(id, walk) => open(id, files?.state === 'files' ? files.onScreen : [], walk)"
          />
        </section>
        <section v-for="group in files.kept" :key="group.step" class="kitman-file-group" :aria-labelledby="`run-evidence-kept-${group.step}`">
          <header>
            <h3 :id="`run-evidence-kept-${group.step}`">{{ group.step }}</h3>
            <span class="text-xs text-muted">{{ runFileMakers.program.label }}</span>
          </header>
          <RunsRunFileTiles :files="group.files" :walkthrough="[]" :links="links" @open="id => open(id, group.files)" />
        </section>
      </div>
      <aside v-if="recordedOrMissing" class="kitman-evidence-recorded" aria-labelledby="run-evidence-recorded">
        <h3 id="run-evidence-recorded">Recorded by Kitman</h3>
        <p class="text-xs text-muted">{{ runFileMakers.check.means }}</p>
        <section v-for="group in files.recorded" :key="`${group.step}:${group.check ?? ''}`" :aria-label="group.check ?? group.step">
          <h4>{{ group.check ?? group.step }}</h4>
          <button
            v-for="file in group.files"
            :key="file.id"
            type="button"
            class="kitman-evidence-recording"
            :aria-label="`Open ${file.label}`"
            @click="open(file.id, group.files)"
          >
            <RunsRunFileThumb :file="file" :links="links" />
            <span class="min-w-0 flex-1">
              <strong class="block truncate text-sm">{{ file.name }}</strong>
              <span class="block text-xs text-muted">{{ group.step }} · {{ formatBytes(file.byteSize) }}</span>
            </span>
          </button>
        </section>
        <section v-if="files.missing.length" aria-label="Missing evidence">
          <h4>Missing evidence</h4>
          <div v-for="file in files.missing" :key="file.id" class="kitman-evidence-missing" role="group" :aria-label="`${file.name}, ${file.state.line}`">
            <UIcon name="i-lucide-triangle-alert" class="size-4 shrink-0" />
            <span class="min-w-0">
              <strong class="block truncate text-sm">{{ file.name }}</strong>
              <span class="block text-xs text-muted" :title="file.state.exact">{{ file.step }} · {{ file.state.line }}. {{ file.state.why }}</span>
            </span>
          </div>
        </section>
      </aside>
    </div>
    <p class="sr-only" role="status">{{ said }}</p>
    <RunsRunFileViewer
      v-model:open="viewerOpen"
      :files="viewing?.files ?? []"
      :start-id="viewing?.id ?? ''"
      :walkthrough="viewing?.walkthrough"
      :run-id="runId"
      :links="links"
      :remove="remove"
      :retention-days="storage?.runFileRetentionDays"
    />
  </section>
</template>
