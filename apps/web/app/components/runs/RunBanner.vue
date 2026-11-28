<script setup lang="ts">
import type { QuestionView } from '~/utils/questionnaire'
import type { RunBanner } from '~/utils/run-page'
import type { RunStatusView } from '~/utils/run-status'

defineProps<{
  readonly banner: RunBanner
  readonly status: RunStatusView
  /** The banner's open Questions, with where each comes from. */
  readonly questions?: readonly QuestionView[]
  readonly submit?: (view: QuestionView, value: string) => Promise<boolean>
}>()

const emit = defineEmits<{ findings: [] }>()

const questionnaire = useTemplateRef<{ focus: (id?: string) => Promise<void> }>('questionnaire')

defineExpose({ focusAnswer: (id?: string) => questionnaire.value?.focus(id) })
</script>

<template>
  <div :class="['kitman-run-banner', `kitman-status-${status.role}`]" :role="banner.kind === 'question' ? undefined : 'status'">
    <RunsRunStatusGlyph :glyph="status.glyph" />
    <div class="kitman-run-banner-copy">
      <strong>{{ banner.title }}</strong>
      <QuestionsQuestionnaire
        v-if="banner.kind === 'question' && questions && submit"
        ref="questionnaire"
        :questions="questions"
        :submit="submit"
      />
      <p v-else-if="banner.kind === 'blocked' || banner.kind === 'failed' || banner.kind === 'paused'">{{ banner.text }}</p>
      <ul v-else-if="banner.kind === 'partial' || banner.kind === 'queued' || banner.kind === 'turn'" class="list-disc pl-5">
        <li v-for="item in banner.items" :key="item">{{ item }}</li>
      </ul>
    </div>
    <div v-if="banner.kind === 'blocked' || banner.kind === 'partial'" class="kitman-run-banner-actions">
      <UButton v-if="banner.kind === 'blocked'" :to="banner.link.to" :label="banner.link.label" icon="i-lucide-server" size="sm" color="neutral" variant="outline" />
      <UButton v-else label="See findings" size="sm" color="neutral" variant="outline" @click="emit('findings')" />
    </div>
  </div>
</template>
