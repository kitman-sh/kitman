<script setup lang="ts">
import { questionnaireStep, type QuestionView } from '~/utils/questionnaire'

const props = defineProps<{
  /** The open Questions, in the order to ask them. */
  readonly questions: readonly QuestionView[]
  /** Answers one; false when it was refused, so the questionnaire stays on it. */
  readonly submit: (view: QuestionView, value: string) => Promise<boolean>
  readonly autofocus?: boolean
}>()

const emit = defineEmits<{ done: [] }>()

const answered = ref<ReadonlySet<string>>(new Set())

const current = ref<string>()

const pending = ref(false)

/** After the first answer, focus follows the questionnaire so the keyboard can carry on. */
const moved = ref(false)

const step = computed(() =>
  questionnaireStep(
    props.questions.map(question => question.id),
    answered.value,
    current.value
  )
)

const shown = computed(() => props.questions.find(question => question.id === step.value.current))

const go = (by: 1 | -1) => {
  const { remaining } = step.value
  const at = remaining.indexOf(step.value.current ?? '')

  current.value = remaining[(at + by + remaining.length) % remaining.length]
  moved.value = true
}

const form = useTemplateRef<{ focus: () => void }>('form')

const answer = async (value: string) => {
  const view = shown.value

  if (view === undefined || pending.value) return

  pending.value = true

  const done = await props.submit(view, value).finally(() => {
    pending.value = false
  })

  if (!done) {
    // A control disabled while the answer was pending drops focus to the page; give it back.
    if (document.activeElement === null || document.activeElement === document.body) {
      await nextTick()
      form.value?.focus()
    }

    return
  }

  answered.value = new Set([...answered.value, view.id])
  moved.value = true

  if (step.value.remaining.length === 0) emit('done')
}

/** Focuses the shown Question, or first moves to `id` while it is still open. */
const focus = async (id?: string) => {
  if (id !== undefined && step.value.remaining.includes(id)) current.value = id
  await nextTick()
  form.value?.focus()
}

defineExpose({ focus })
</script>

<template>
  <section class="kitman-questionnaire" aria-label="Questions for you">
    <header v-if="step.total > 1" class="kitman-questionnaire-progress">
      <span class="font-medium text-highlighted" aria-live="polite">Question {{ step.position }} of {{ step.total }}</span>
      <UProgress :model-value="step.total - step.remaining.length" :max="step.total" size="sm" class="min-w-16 flex-1" aria-label="Questions answered" />
      <div v-if="step.remaining.length > 1" class="flex gap-1">
        <UButton icon="i-lucide-chevron-left" color="neutral" variant="ghost" size="xs" aria-label="Previous Question" @click="go(-1)" />
        <UButton icon="i-lucide-chevron-right" color="neutral" variant="ghost" size="xs" aria-label="Next Question" @click="go(1)" />
      </div>
    </header>

    <template v-if="shown">
      <p v-if="shown.source" class="kitman-question-source">
        <NuxtLink :to="shown.source.runTo" class="hover:underline">
          {{ shown.source.loop }} Run <span class="font-mono">…{{ shown.runId.slice(-6) }}</span>
        </NuxtLink>
        <template v-if="shown.source.task">
          <span aria-hidden="true">·</span>
          <NuxtLink :to="shown.source.task.to" class="hover:underline">
            <span v-if="shown.source.task.key" class="font-mono">{{ shown.source.task.key }}</span>
            {{ shown.source.task.title }}
          </NuxtLink>
        </template>
        <span aria-hidden="true">·</span>
        <span>Step <span class="font-mono">{{ shown.stepKey }}</span></span>
        <span v-if="shown.source.stepTo" aria-hidden="true">·</span>
        <NuxtLink v-if="shown.source.stepTo" :to="shown.source.stepTo" class="inline-flex items-center gap-1 text-primary hover:underline">
          <UIcon name="i-lucide-scroll-text" class="size-3.5" aria-hidden="true" />
          Transcript
        </NuxtLink>
      </p>
      <QuestionsQuestionForm
        ref="form"
        :key="shown.id"
        :view="shown"
        :pending="pending"
        :autofocus="autofocus || moved"
        @answer="answer"
      />
    </template>
    <p v-else-if="step.total > 0" class="text-sm text-muted" role="status">All answered. The Run carries on.</p>
    <p v-else class="text-sm text-muted">No Question is open any more.</p>
  </section>
</template>
