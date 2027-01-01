<script setup lang="ts">
import { useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TaskClassifierTagEntry } from '@kitman/core'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureMessage, invalidateKeysAtom, readValue, readView } from '~/utils/kitman-atoms'
import { correctTaskTagsAtom, taskKeys, taskTagsAtom } from '~/utils/task-atoms'

const props = defineProps<{ workspaceId: string; task: TeamTask }>()

const tagsState = useAtomValue(() => taskTagsAtom(props.workspaceId)(props.task.id))

const view = computed(() => readView(tagsState.value))

const response = computed(() => readValue(view.value))

const items = computed(() => response.value?.items ?? [])

const canCorrect = computed(() => response.value?.canCorrect === true)

const invalidate = useAtomSet(() => invalidateKeysAtom)

const reload = () => invalidate([taskKeys.tags(props.task.id)])

const sendCorrection = useAtomSet(() => correctTaskTagsAtom, { mode: 'promiseExit' })

const toast = useToast()

const editing = ref<string>()

const draftOne = ref<string>()

const draftMany = ref<string[]>([])

const saving = ref(false)

const startEdit = (entry: TaskClassifierTagEntry) => {
  editing.value = entry.classifier.name

  const existing = entry.correction && !entry.correction.outdated ? entry.correction.tags : []

  if (entry.classifier.cardinality === 'one') {
    draftOne.value = existing[0]
    draftMany.value = []
  } else {
    draftOne.value = undefined
    draftMany.value = [...existing]
  }
}

const cancelEdit = () => {
  editing.value = undefined
  draftOne.value = undefined
  draftMany.value = []
}

watch(
  () => props.task.id,
  () => cancelEdit()
)

const toggleManyTag = (tag: string) => {
  if (draftMany.value.includes(tag)) draftMany.value = draftMany.value.filter(other => other !== tag)
  else draftMany.value = [...draftMany.value, tag]
}

const saveCorrection = async (entry: TaskClassifierTagEntry) => {
  const tags =
    entry.classifier.cardinality === 'one' ? (draftOne.value === undefined ? [] : [draftOne.value]) : draftMany.value

  if (tags.length === 0) return

  saving.value = true

  try {
    const exit = await sendCorrection({
      workspaceId: props.workspaceId,
      taskId: props.task.id,
      classifier: entry.classifier.name,
      tags
    })

    if (Exit.isSuccess(exit)) {
      toast.add({ title: `Updated ${entry.classifier.name}`, color: 'success', icon: 'i-lucide-check' })
      cancelEdit()
      reload()

      return
    }

    toast.add({
      title: 'The tag correction was not saved',
      description: failureMessage(exit.cause),
      color: 'error',
      icon: 'i-lucide-circle-alert'
    })
  } finally {
    saving.value = false
  }
}

const clearCorrection = async (entry: TaskClassifierTagEntry) => {
  saving.value = true

  try {
    const exit = await sendCorrection({
      workspaceId: props.workspaceId,
      taskId: props.task.id,
      classifier: entry.classifier.name,
      tags: null
    })

    if (Exit.isSuccess(exit)) {
      toast.add({ title: `Cleared ${entry.classifier.name} correction`, color: 'success', icon: 'i-lucide-check' })
      cancelEdit()
      reload()

      return
    }

    toast.add({
      title: 'The tag correction was not cleared',
      description: failureMessage(exit.cause),
      color: 'error',
      icon: 'i-lucide-circle-alert'
    })
  } finally {
    saving.value = false
  }
}

const formatTags = (tags: TaskClassifierTagEntry['tags']) =>
  tags === 'unknown' ? 'unknown' : tags.length === 0 ? '(none)' : tags.join(', ')

const stageLabel = (stage: TaskClassifierTagEntry['stage']) => stage ?? 'undecided'

const runPath = (runId: string) => `/runs/${encodeURIComponent(runId)}`

const shortSha = (sha: string) => sha.slice(0, 8)
</script>

<template>
  <section
    v-if="view.state !== 'loading' && (view.state === 'failed' || items.length > 0)"
    class="kitman-task-tags space-y-2"
    aria-labelledby="task-tags-heading"
  >
    <div class="flex items-center justify-between gap-2">
      <h2 id="task-tags-heading" class="text-sm font-medium text-default">Tags</h2>
    </div>

    <UAlert
      v-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Tags could not be loaded"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />

    <ul v-else class="space-y-2">
      <li
        v-for="entry in items"
        :key="entry.classifier.id"
        class="rounded-md border border-default p-2.5 text-sm space-y-1.5"
        :data-classifier="entry.classifier.name"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-1.5 min-w-0">
            <span class="font-medium text-default">{{ entry.classifier.name }}</span>
            <span class="text-highlighted">{{ formatTags(entry.tags) }}</span>
            <UBadge color="neutral" variant="subtle" size="xs" data-stage-badge>
              {{ stageLabel(entry.stage) }}
            </UBadge>
            <UBadge v-if="entry.correction?.outdated" color="warning" variant="subtle" size="xs" data-outdated-badge>
              outdated
            </UBadge>
            <UBadge v-if="entry.model?.stale" color="warning" variant="subtle" size="xs" data-stale-badge>
              stale
            </UBadge>
            <UBadge v-if="entry.model?.mode === 'shadow'" color="info" variant="subtle" size="xs">
              shadow
            </UBadge>
            <UBadge
              v-if="entry.tentativeTags && entry.tentativeTags.length > 0"
              color="neutral"
              variant="outline"
              size="xs"
              data-tentative-badge
            >
              tentative: {{ entry.tentativeTags.join(', ') }}
            </UBadge>
          </div>

          <div v-if="canCorrect && editing !== entry.classifier.name" class="flex items-center gap-1">
            <UButton
              size="xs"
              color="neutral"
              variant="ghost"
              :label="entry.correction ? 'Change' : 'Correct'"
              :data-correct-button="entry.classifier.name"
              @click="startEdit(entry)"
            />
            <UButton
              v-if="entry.correction"
              size="xs"
              color="neutral"
              variant="ghost"
              label="Clear"
              :disabled="saving"
              :title="saving ? 'Wait until the tag correction finishes' : undefined"
              :data-clear-button="entry.classifier.name"
              @click="clearCorrection(entry)"
            />
          </div>
        </div>

        <p v-if="entry.correction?.outdated" class="text-xs text-warning">
          Outdated correction ({{ entry.correction.tags.join(', ') }}) is ignored because it no longer fits
          {{ entry.classifier.name }}.
        </p>

        <div v-if="entry.model" class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
          <span>
            Model:
            <template v-if="entry.model.tags && entry.model.tags.length > 0">
              {{ entry.model.tags.join(', ') }}
            </template>
            <template v-else>{{ entry.model.status }}</template>
          </span>
          <NuxtLink :to="runPath(entry.model.runId)" class="underline hover:text-default">
            Run {{ entry.model.runId.slice(0, 8) }}
          </NuxtLink>
          <span v-if="entry.model.headSha">head {{ shortSha(entry.model.headSha) }}</span>
          <span>rev {{ entry.model.classifierRevision }}</span>
          <span v-if="entry.model.redacted">excerpt fields hidden</span>
        </div>

        <div v-if="entry.neighbours && entry.neighbours.length > 0" class="space-y-1 text-xs text-muted" :data-neighbours="entry.classifier.name">
          <p class="font-medium">Similar tagged tasks</p>
          <ul class="space-y-0.5 pl-3">
            <li v-for="neighbour in entry.neighbours" :key="neighbour.taskId" class="flex flex-wrap items-center gap-1.5">
              <NuxtLink :to="neighbour.link" class="underline hover:text-default">
                {{ neighbour.title }}
              </NuxtLink>
              <span class="text-highlighted">{{ neighbour.tags.join(', ') }}</span>
            </li>
          </ul>
        </div>

        <div
          v-if="canCorrect && editing === entry.classifier.name"
          class="space-y-2 border-t border-default pt-2"
          :data-correction-editor="entry.classifier.name"
        >
          <div v-if="entry.classifier.cardinality === 'one'" class="flex flex-wrap gap-1.5" role="radiogroup" :aria-label="`${entry.classifier.name} tag`">
            <UButton
              v-for="tag in entry.classifier.tags"
              :key="tag.name"
              size="xs"
              :color="draftOne === tag.name ? 'primary' : 'neutral'"
              :variant="draftOne === tag.name ? 'solid' : 'outline'"
              :label="tag.name"
              :aria-checked="draftOne === tag.name"
              role="radio"
              :data-tag-option="tag.name"
              @click="draftOne = tag.name"
            />
          </div>
          <div v-else class="flex flex-wrap gap-1.5" role="group" :aria-label="`${entry.classifier.name} tags`">
            <UButton
              v-for="tag in entry.classifier.tags"
              :key="tag.name"
              size="xs"
              :color="draftMany.includes(tag.name) ? 'primary' : 'neutral'"
              :variant="draftMany.includes(tag.name) ? 'solid' : 'outline'"
              :label="tag.name"
              :aria-pressed="draftMany.includes(tag.name)"
              :data-tag-option="tag.name"
              @click="toggleManyTag(tag.name)"
            />
          </div>

          <div class="flex items-center gap-1.5">
            <UButton
              size="xs"
              color="primary"
              label="Save"
              :loading="saving"
              :disabled="
                entry.classifier.cardinality === 'one' ? draftOne === undefined : draftMany.length === 0
              "
              :title="
                (entry.classifier.cardinality === 'one' ? draftOne === undefined : draftMany.length === 0)
                  ? 'Choose a tag first'
                  : undefined
              "
              :data-save-correction="entry.classifier.name"
              @click="saveCorrection(entry)"
            />
            <UButton
              size="xs"
              color="neutral"
              variant="ghost"
              label="Cancel"
              :disabled="saving"
              :title="saving ? 'Wait until the tag correction finishes' : undefined"
              @click="cancelEdit"
            />
          </div>
        </div>
      </li>
    </ul>
  </section>
</template>
