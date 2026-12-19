<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'
import { runFileMakers, runFilesView, type RunFileFilter, type RunFileMakerFilter } from '~/utils/run-files'

const props = defineProps<{ readonly runId: string; readonly workspaceId: string; readonly teamId?: string }>()

const { list, view, links, storage, said, remove } = useRunFiles({
  runId: () => props.runId,
  workspaceId: () => props.workspaceId,
  teamId: () => props.teamId
})

const filter = ref<RunFileFilter>('all')

const maker = ref<RunFileMakerFilter>('all')

const files = computed(() => {
  const read = view.value

  return read.state === 'ready' || read.state === 'stale'
    ? runFilesView(read.value, { filter: filter.value, maker: maker.value, storage: storage.value })
    : undefined
})

const makers = [
  { value: 'all', label: 'Anyone' },
  ...(['check', 'agent', 'program'] as const).map(value => ({ value, label: runFileMakers[value].label }))
] as const satisfies readonly { readonly value: RunFileMakerFilter; readonly label: string }[]

const viewing = ref<{
  readonly id: string
  readonly walkthrough: boolean
  readonly offset?: number
  readonly line?: number
}>()

const parseQueryInt = (value: string | null | readonly (string | null)[] | undefined, min: number) => {
  if (!RuntimeType.isString(value) || !/^\d+$/u.test(value)) return undefined
  const parsed = Number(value)

  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : undefined
}

const viewerOpen = computed({
  get: () => viewing.value !== undefined,
  set: value => {
    if (!value) viewing.value = undefined
  }
})

/** The files the viewer moves between: the walkthrough, or the kept files of the opened file's Step. */
const viewerFiles = computed(() => {
  const shown = files.value

  if (shown?.state !== 'files' || viewing.value === undefined) return []

  const { id, walkthrough } = viewing.value
  const group = shown.groups.find(candidate => candidate.files.some(file => file.id === id))

  return walkthrough ? (group?.walkthrough ?? []) : (group?.files.filter(file => file.state.tone === 'kept') ?? [])
})

const route = useRoute()

/** Opens the file a copied link names once the list has it. */
watch(
  () => [files.value, route.query.file, route.query.offset, route.query.line] as const,
  ([shown, wanted, rawOffset, rawLine]) => {
    if (shown?.state !== 'files' || !RuntimeType.isString(wanted) || viewing.value !== undefined) return

    if (shown.groups.some(group => group.files.some(file => file.id === wanted && file.state.tone === 'kept')))
      viewing.value = {
        id: wanted,
        walkthrough: false,
        offset: parseQueryInt(rawOffset, 0),
        line: parseQueryInt(rawLine, 1)
      }
  },
  { immediate: true }
)
</script>

<template>
  <section class="kitman-record-section kitman-run-files" aria-labelledby="run-files-heading">
    <h2 id="run-files-heading" class="sr-only">Files</h2>
    <div v-if="view.state === 'loading'" class="grid gap-3">
      <USkeleton class="h-5 w-60" />
      <div class="kitman-file-tiles">
        <USkeleton v-for="slot in 8" :key="slot" class="kitman-file-skeleton" />
      </div>
      <span class="sr-only" role="status">Loading this Run’s files</span>
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Couldn’t load this Run’s files"
      :description="`${view.message} The Run itself is fine.`"
      role="alert"
      :actions="[{ label: 'Retry', icon: 'i-lucide-refresh-cw', color: 'neutral', variant: 'outline', onClick: () => void list.refetch() }]"
    />
    <template v-else-if="files">
      <UAlert
        v-if="view.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        title="Showing the files as last read"
        :description="view.message"
        :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void list.refetch() }]"
      />
      <div v-if="files.state === 'locked'" class="kitman-file-lock">
        <UIcon name="i-lucide-lock" class="size-6" />
        <strong>{{ files.title }}</strong>
        <p class="text-sm text-muted">{{ files.detail }}</p>
      </div>
      <div v-else-if="files.state === 'empty'" class="kitman-file-empty">
        <UIcon name="i-lucide-paperclip" class="size-7" />
        <strong>{{ files.title }}</strong>
        <p class="text-sm text-muted">{{ files.detail }}</p>
        <code class="text-xs">attach_file · file()</code>
      </div>
      <template v-else>
        <p class="text-sm text-muted">{{ files.summary }}</p>
        <UAlert
          v-if="files.quota"
          color="warning"
          variant="soft"
          icon="i-lucide-triangle-alert"
          :title="files.quota.title"
          :description="files.quota.detail"
          role="status"
          :actions="[{ label: 'Open Storage', to: '/settings#storage', color: 'neutral', variant: 'outline' }]"
        />
        <CommonFilterChips v-model="filter" label="Show" :items="files.chips" />
        <CommonFilterChips v-model="maker" label="Made by" :items="makers" />
        <section v-if="files.removed.length" class="kitman-file-group" aria-labelledby="run-files-removed">
          <header><h3 id="run-files-removed">Removed</h3></header>
          <RunsRunFileTiles :files="files.removed" :walkthrough="[]" :links="links" />
        </section>
        <section
          v-for="group in files.groups"
          :key="group.step"
          class="kitman-file-group"
          :aria-labelledby="`run-files-${group.step}`"
        >
          <header>
            <h3 :id="`run-files-${group.step}`">{{ group.step }}</h3>
            <span class="text-xs text-muted">{{ group.files.length }} file{{ group.files.length === 1 ? '' : 's' }}</span>
          </header>
          <RunsRunFileTiles
            :files="group.files"
            :walkthrough="group.walkthrough"
            :links="links"
            @open="(id, walkthrough) => (viewing = { id, walkthrough })"
          />
        </section>
        <p v-if="files.groups.length === 0 && files.removed.length === 0" class="text-sm text-muted">No files with this filter.</p>
      </template>
    </template>
    <p class="sr-only" role="status">{{ said }}</p>
    <RunsRunFileViewer
      v-model:open="viewerOpen"
      :files="viewerFiles"
      :start-id="viewing?.id ?? ''"
      :start-offset="viewing?.offset"
      :start-line="viewing?.line"
      :walkthrough="viewing?.walkthrough"
      :run-id="runId"
      :links="links"
      :remove="remove"
      :retention-days="storage?.runFileRetentionDays"
    />
  </section>
</template>
