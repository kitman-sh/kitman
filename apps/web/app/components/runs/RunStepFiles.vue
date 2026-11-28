<script setup lang="ts">
import { stepFilesView } from '~/utils/run-files'

const props = defineProps<{
  readonly runId: string
  readonly workspaceId: string
  readonly teamId?: string
  readonly step: string
  readonly attemptId?: string
  readonly open: boolean
}>()

const emit = defineEmits<{ toggle: [] }>()

const { list, view, links, storage, said, remove } = useRunFiles({
  runId: () => props.runId,
  workspaceId: () => props.workspaceId,
  teamId: () => props.teamId,
  step: () => props.step
})

const files = computed(() => {
  const read = view.value

  return read.state === 'ready' || read.state === 'stale'
    ? stepFilesView(read.value, { step: props.step, attemptId: props.attemptId, storage: storage.value })
    : undefined
})

const viewing = ref<{ readonly id: string; readonly walkthrough: boolean }>()

const viewerOpen = computed({
  get: () => viewing.value !== undefined,
  set: value => {
    if (!value) viewing.value = undefined
  }
})

const viewerFiles = computed(() => {
  const shown = files.value

  if (shown?.state !== 'files' || viewing.value === undefined) return []

  return viewing.value.walkthrough ? shown.walkthrough : shown.files.filter(file => file.state.tone === 'kept')
})
</script>

<template>
  <RunsRunStepSection id="step-files" title="Files" :aside="files?.aside" :open="open" @toggle="emit('toggle')">
    <div v-if="view.state === 'loading'" class="kitman-file-tiles">
      <USkeleton v-for="slot in 4" :key="slot" class="kitman-file-skeleton" />
      <span class="sr-only" role="status">Loading the Step’s files</span>
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Couldn’t load files"
      role="alert"
      :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void list.refetch() }]"
    />
    <template v-else-if="files">
      <p v-if="files.state === 'locked'" class="flex items-center gap-2 text-sm text-muted">
        <UIcon name="i-lucide-lock" class="shrink-0" />{{ files.title }}
      </p>
      <p v-else-if="files.state === 'empty'" class="text-sm text-muted">{{ files.title }}</p>
      <template v-else>
        <RunsRunFileTiles
          :files="files.files"
          :walkthrough="files.walkthrough"
          :links="links"
          @open="(id, walkthrough) => (viewing = { id, walkthrough })"
        />
        <p v-if="files.otherAttempts" class="text-xs text-muted">
          Other attempts of this Step kept {{ files.otherAttempts }} more file{{ files.otherAttempts === 1 ? '' : 's' }}. Choose an attempt above to see its files.
        </p>
      </template>
    </template>
    <p class="sr-only" role="status">{{ said }}</p>
    <RunsRunFileViewer
      v-model:open="viewerOpen"
      :files="viewerFiles"
      :start-id="viewing?.id ?? ''"
      :walkthrough="viewing?.walkthrough"
      :run-id="runId"
      :links="links"
      :remove="remove"
      :retention-days="storage?.runFileRetentionDays"
    />
  </RunsRunStepSection>
</template>
