<script setup lang="ts">
import type { Question } from '@kitman/core'
import { pmInterruptionOf } from '@kitman/core/pm-interruption'
import { notAppliedReason } from '@kitman/core/target-date-answer'
import { rateQuestionAtom } from '~/utils/inbox-atoms'
import { ratablePmQuestions } from '~/utils/inbox-view'

const props = defineProps<{ questions: readonly Question[]; userId: string }>()

const rate = useAtomAction(rateQuestionAtom)

/** Ratings given here, shown before the Run is read again. */
const given = ref<Record<string, boolean>>({})

watch(
  () => new Map(props.questions.map(question => [question.id, pmInterruptionOf(question)?.mine])),
  (stored, before) => {
    given.value = Object.fromEntries(Object.entries(given.value).filter(([id]) => stored.get(id) === before.get(id)))
  }
)

const ratable = computed(() => ratablePmQuestions(props.questions, props.userId))

const ratingOf = (question: Question) => given.value[question.id] ?? pmInterruptionOf(question)?.mine

async function rateAs(question: Question, mine: boolean) {
  if (await rate.run({ runId: question.runId, questionId: question.id, mine }))
    given.value = { ...given.value, [question.id]: mine }
}
</script>

<template>
  <section v-if="ratable.length > 0" class="space-y-2" aria-label="Rate the PM's interruptions">
    <div v-for="question in ratable" :key="question.id" class="flex flex-wrap items-center gap-2 text-sm">
      <span class="text-muted">{{ question.prompt }}</span>
      <span v-if="notAppliedReason(question.resolutionOutcome)" data-question-not-applied class="w-full text-warning wrap-anywhere">
        Not applied: {{ notAppliedReason(question.resolutionOutcome) }}
      </span>
      <span :id="`rate-${question.id}`">Was this yours to decide?</span>
      <div role="group" class="flex gap-1" :aria-labelledby="`rate-${question.id}`">
        <UButton
          v-for="choice in [true, false]"
          :key="String(choice)"
          size="xs"
          color="neutral"
          :variant="ratingOf(question) === choice ? 'solid' : 'outline'"
          :aria-pressed="ratingOf(question) === choice"
          :loading="rate.pending.value"
          :label="choice ? 'Yes' : 'No'"
          @click="rateAs(question, choice)"
        />
      </div>
    </div>
    <p v-if="rate.failure.value" class="text-sm text-error" role="alert">{{ rate.failure.value }}</p>
  </section>
</template>
