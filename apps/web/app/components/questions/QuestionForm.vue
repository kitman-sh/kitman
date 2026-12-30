<script setup lang="ts">
import { isWorkspaceAdmin } from '~~/shared/types/settings'
import { keyAnswer, moveSelection, type QuestionView } from '~/utils/questionnaire'

const props = defineProps<{ readonly view: QuestionView; readonly pending?: boolean; readonly autofocus?: boolean }>()

const emit = defineEmits<{ answer: [value: string] }>()

const deployed = props.view.deploy

const session = deployed === undefined ? undefined : useAuthSessionQuery(computed(() => deployed.workspaceId))

const mayAnswer = computed(() => session === undefined || isWorkspaceAdmin(session.data.value))

/** The Question with only the answers this person may give. */
const asked = computed((): QuestionView => (mayAnswer.value ? props.view : { ...props.view, options: [], freeText: false }))

const selected = ref(props.view.preselected)

const variant = useMainActionVariant(() => props.view.networkHost === undefined)

const words = ref('')

const root = useTemplateRef<HTMLElement>('root')

const selectedLabel = computed(() => props.view.options.find(option => option.answer === selected.value)?.label)

const optionButton = (value: string | undefined) =>
  [...(root.value?.querySelectorAll<HTMLElement>('[data-question-option]') ?? [])].find(
    button => button.dataset.questionOption === value
  )

const hostRequest = useTemplateRef<{ focus: () => void }>('hostRequest')

const focusStart = () =>
  (
    hostRequest.value ??
    optionButton(selected.value) ??
    root.value?.querySelector<HTMLElement>('[data-question-suggestion]') ??
    root.value?.querySelector<HTMLElement>('[data-question-option], textarea')
  )?.focus()

defineExpose({ focus: focusStart })

onMounted(() => {
  if (props.autofocus) focusStart()
})

const answer = (value: string | undefined) => {
  const trimmed = value?.trim()

  if (props.pending || trimmed === undefined || trimmed === '') return
  emit('answer', trimmed)
}

const onKey = (event: KeyboardEvent) => {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return

  const target = event.target

  // Other controls and links, such as the typed answer's submit button, keep their own keys.
  if (target !== root.value && !(target instanceof HTMLElement && target.matches('[data-question-option]'))) return

  if (event.key === 'ArrowDown' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
    const next = moveSelection(asked.value, selected.value, event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1)

    if (next === undefined) return
    event.preventDefault()
    selected.value = next
    optionButton(next)?.focus()

    return
  }

  const value = keyAnswer(asked.value, event.key, selected.value)

  // Enter on a focused card with nothing picked does nothing, rather than clicking that card.
  if (event.key === 'Enter') event.preventDefault()

  if (value === undefined) return
  event.preventDefault()
  selected.value = asked.value.options.some(option => option.answer === value) ? value : selected.value
  answer(value)
}

const optionCount = computed(() => asked.value.options.filter(option => option.key !== undefined).length)

const hint = computed(() => {
  const keys = optionCount.value === 0 ? [] : [optionCount.value === 1 ? '1 answers' : `1–${optionCount.value} answer`]

  return [...keys, ...(selected.value === undefined ? [] : ['Enter takes the selected answer'])].join(' · ')
})
</script>

<template>
  <QuestionsNetworkHostRequest
    v-if="view.networkHost"
    ref="hostRequest"
    :request="view.networkHost"
    :pending="pending"
    @answer="answer"
  />
  <div v-else ref="root" class="kitman-question" @keydown="onKey">
    <QuestionsDeployApproval v-if="view.deploy" :deploy="view.deploy.files" />
    <QuestionsPromptMarkdown v-else :text="view.prompt" class="kitman-question-prompt" />
    <QuestionsSplitProposal v-if="view.split" :split="view.split" />
    <p v-if="view.pm" data-question-pm class="text-sm text-muted">
      {{ view.pm.kind }}, asked by <NuxtLink :to="`/runs/${view.pm.askedByRunId}`" class="underline">its PM</NuxtLink>.
    </p>
    <p v-if="view.pmHandedToPerson" data-question-pm-handoff class="text-sm text-muted">
      {{ view.pmHandedToPerson }}
    </p>
    <p v-if="!mayAnswer" data-question-read-only class="text-sm text-muted">Only an owner or admin of the Workspace may answer this.</p>
    <p v-else-if="view.humanOnly" data-question-human-only class="text-sm text-muted">
      Only a person may answer this<template v-if="view.refusedOperation">: Kitman refused the agent {{ view.refusedOperation }}</template>.
    </p>

    <div v-if="asked.options.length" role="radiogroup" aria-label="Answers" class="kitman-question-options">
      <CommonShortcutTip
        v-for="(option, index) in asked.options"
        :key="option.answer"
        :text="option.key === undefined ? '' : 'Choose this answer'"
        :keys="option.key === undefined ? [] : [String(option.key)]"
      >
        <button
          type="button"
          role="radio"
          class="kitman-question-option"
          :data-question-option="option.answer"
          :aria-checked="selected === option.answer"
          :aria-keyshortcuts="option.key === undefined ? undefined : String(option.key)"
          :tabindex="selected === option.answer || (selected === undefined && index === 0) ? 0 : -1"
          :aria-disabled="pending"
          @click="answer(option.answer)"
        >
          <span class="kitman-question-option-copy">
            <span class="kitman-question-option-label">
              {{ option.label }}
              <span v-if="option.recommended" class="kitman-pick">Recommended</span>
            </span>
            <span v-if="option.description" class="kitman-question-option-description">{{ option.description }}</span>
            <span v-if="option.recommended && view.reason" class="kitman-question-option-reason">{{ view.reason }}</span>
          </span>
        </button>
      </CommonShortcutTip>
    </div>

    <div v-if="view.suggestion" class="kitman-question-suggestion">
      <p>
        <span class="font-medium text-highlighted">Recommended:</span> {{ view.suggestion }}
        <span v-if="view.reason" class="block text-muted">{{ view.reason }}</span>
      </p>
      <UButton data-question-suggestion label="Answer with this" icon="i-lucide-check" size="sm" color="neutral" variant="outline" :loading="pending" @click="answer(view.suggestion)" />
    </div>
    <p v-else-if="view.informationOnly && view.reason" class="text-sm text-muted">No recommendation: {{ view.reason }}</p>

    <form v-if="asked.freeText" class="kitman-question-words" @submit.prevent="answer(words)">
      <p v-if="view.accepts" :id="`question-accepts-${view.id}`" class="w-full text-sm text-muted">{{ asked.options.length ? 'Or answer in JSON' : 'Answer in JSON' }}: {{ view.accepts }}</p>
      <label :for="`question-words-${view.id}`" class="sr-only">{{ view.accepts ? 'Answer in JSON' : 'Answer in your own words' }}</label>
      <UTextarea
        :id="`question-words-${view.id}`"
        v-model="words"
        :rows="2"
        autoresize
        class="min-w-0 flex-1"
        :aria-describedby="view.accepts ? `question-accepts-${view.id}` : undefined"
        :placeholder="view.accepts ? 'Your answer, in JSON' : asked.options.length ? 'Or answer in your own words' : 'Your answer'"
        @keydown.enter.ctrl.prevent="answer(words)"
        @keydown.enter.meta.prevent="answer(words)"
      />
      <UButton type="submit" label="Answer" :variant="asked.options.length ? 'soft' : variant" :loading="pending" :disabled="pending || !words.trim()" :title="!words.trim() ? 'Write your answer first' : undefined" />
    </form>

    <div v-if="asked.options.length" class="kitman-question-submit">
      <UButton
        :label="selected === undefined ? 'Pick an answer' : `Answer “${selectedLabel}”`"
        icon="i-lucide-check"
        :variant="variant"
        :loading="pending"
        :disabled="pending || selected === undefined"
        :title="selected === undefined ? 'Pick an answer first' : undefined"
        @click="answer(selected)"
      />
      <span v-if="hint" class="kitman-question-hint">{{ hint }}</span>
    </div>
  </div>
</template>
