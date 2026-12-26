<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { useAtomValue } from '@effect/atom-vue'
import { formatBytes, runFileStorageWords, storageLimitWords } from '@kitman/core/browser'
import { readValue, readView } from '~/utils/kitman-atoms'
import { runFileRetentionChangeAtom, workspaceStorageAtom } from '~/utils/settings-atoms'
import { isFull, meterLabel, meterParts, parseRetention, retentionEffect, savedMessage, usedPercent } from '~/utils/storage-settings'

const props = defineProps<{
  readonly workspaceId: string
  readonly workspaceName: string
  readonly canChange: boolean
}>()

const storage = useAtomValue(() => workspaceStorageAtom(props.workspaceId))

const read = computed(() => readValue(readView(storage.value)))

const full = computed(() => read.value !== undefined && isFull(read.value))

const days = ref('')

watch(
  () => read.value?.runFileRetentionDays,
  saved => {
    days.value = saved === undefined || saved === null ? '' : String(saved)
  },
  { immediate: true }
)

const parsed = computed(() => parseRetention(days.value))

const changed = computed(() => 'days' in parsed.value && parsed.value.days !== (read.value?.runFileRetentionDays ?? null))

const shownError = ref(false)

const saved = ref('')

const { run, pending, failure, value } = useAtomAction(() => runFileRetentionChangeAtom(props.workspaceId))

watch(days, () => {
  shownError.value = false
  saved.value = ''
})

async function save() {
  shownError.value = true

  if (!('days' in parsed.value)) return

  if (await run(parsed.value.days) && value.value) saved.value = savedMessage(value.value)
}

const fieldError = computed(() => {
  if (failure.value) return failure.value

  return shownError.value && 'error' in parsed.value ? parsed.value.error : undefined
})
</script>

<template>
  <div class="kitman-storage">
    <USkeleton v-if="!read" class="h-36 w-full" />
    <section v-else class="kitman-storage-card" aria-labelledby="storage-usage-heading">
      <div class="kitman-storage-card-title">
        <h3 id="storage-usage-heading">
          {{ workspaceName }} uses {{ formatBytes(read.usedBytes)
          }}<template v-if="read.quotaBytes !== null"> of {{ formatBytes(read.quotaBytes) }}</template>
        </h3>
        <UBadge v-if="full" color="error" variant="soft" label="Full" />
        <UBadge v-else-if="usedPercent(read) !== undefined" color="neutral" variant="soft" :label="`${usedPercent(read)}%`" />
      </div>
      <div class="kitman-storage-meter" role="img" :aria-label="meterLabel(read)">
        <span
          v-for="part in meterParts(read)"
          :key="part.purpose"
          :class="`is-${part.purpose}`"
          :style="{ width: `${part.percent}%` }"
        />
      </div>
      <ul class="kitman-storage-legend" aria-label="Storage by use">
        <li v-for="part in meterParts(read)" :key="part.purpose">
          <i :class="`is-${part.purpose}`" aria-hidden="true" />
          <span>{{ part.label }}</span>
          <span class="kitman-storage-size">{{ part.size }}</span>
        </li>
      </ul>
      <div v-if="read.runFiles" class="kitman-storage-effect">
        <p>Run files count what they take in storage, compressed. They are:</p>
        <ul class="list-disc ps-5" aria-label="Where Run files are">
          <li v-for="line in runFileStorageWords(read.runFiles)" :key="line">{{ line }}</li>
        </ul>
        <p>Refused, removed and expired files don't count.</p>
      </div>
      <UAlert
        v-if="full"
        color="warning"
        variant="soft"
        icon="i-lucide-triangle-alert"
        title="Storage is full"
        description="New Run files take the room of the oldest files of settled Runs. Once none are left, new files aren't kept: Runs keep going, and each file that isn't kept shows on its Run with this reason. Shortening retention frees space within an hour."
        role="status"
      />
    </section>

    <section class="kitman-storage-card" aria-labelledby="storage-retention-heading">
      <h3 id="storage-retention-heading">How long Run files are kept</h3>
      <form class="kitman-storage-form" novalidate @submit.prevent="save">
        <UFormField
          label="Days after a Run settles"
          name="runFileRetentionDays"
          help="Leave empty to keep them as long as their Run. At least 1 day. Transcripts have their own setting."
          :error="fieldError"
        >
          <UInput
            v-model="days"
            inputmode="numeric"
            placeholder="As long as the Run"
            :disabled="!canChange"
            class="w-full sm:w-56"
          />
        </UFormField>
        <p v-if="changed && 'days' in parsed" class="kitman-storage-effect">{{ retentionEffect(parsed) }}</p>
        <div>
          <UButton type="submit" label="Save" size="sm" :loading="pending" :disabled="!canChange" :title="canChange ? undefined : 'Only Workspace owners and admins change this'" />
        </div>
        <p v-if="saved" class="kitman-storage-effect" role="status">{{ saved }}</p>
        <p v-if="!canChange" class="text-sm text-muted">Only Workspace owners and admins change how long Run files are kept.</p>
      </form>
    </section>

    <section v-if="read" class="kitman-storage-card" aria-labelledby="storage-limits-heading">
      <h3 id="storage-limits-heading">Limits</h3>
      <dl class="kitman-storage-limits">
        <dt>Workspace</dt>
        <dd>{{ read.quotaBytes === null ? 'No limit' : storageLimitWords.quota(read.quotaBytes) }}</dd>
        <dt>Files</dt>
        <dd>{{ storageLimitWords.file(read.limits.fileBytes) }}</dd>
        <dt>Runs</dt>
        <dd>{{ storageLimitWords.run(read.limits.filesPerRun) }}</dd>
      </dl>
      <p class="text-sm text-muted">
        Set by whoever runs this Kitman. Deleting a Run, a {{ missionCopy.noun }} or the Workspace deletes its files.
      </p>
    </section>
  </div>
</template>
