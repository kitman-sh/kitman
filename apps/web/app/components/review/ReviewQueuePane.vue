<script setup lang="ts">
import type { ReviewQueueItem } from '@kitman/core'
import { answerLabel } from '@kitman/core/question-choices'
import { taskPath } from '~~/shared/types/canonical-routes'
import { answerRunAtom } from '~/utils/inbox-atoms'
import { reviewMemoryAtom } from '~/utils/knowledge'
import { questionView } from '~/utils/questionnaire'
import { reviewActions } from '~/utils/review-queue'

const props = defineProps<{ readonly item: ReviewQueueItem; readonly workspaceId: string; readonly userId: string }>()

const emit = defineEmits<{ resolved: []; skip: [] }>()

const actions = computed(() => reviewActions(props.item))

const view = computed(() => (props.item.question === undefined ? undefined : questionView(props.item.question)))

const approval = useTemplateRef<{ approve: () => Promise<void>; requestChanges: () => Promise<void> }>('approval')

const root = useTemplateRef<HTMLElement>('root')

const answer = useAtomAction(answerRunAtom)

const memory = useAtomAction(reviewMemoryAtom)

const accepting = ref<boolean>()

const toast = useToast()

const answerWith = async (value: string) => {
  const question = props.item.question

  if (question === undefined || answer.pending.value) return

  if (await answer.run({ userId: props.userId, runId: question.runId, question: question.id, value })) {
    toast.add({ title: `Answered “${answerLabel(question, value)}”`, description: 'The Run carries on.', icon: 'i-lucide-check' })
    emit('resolved')
  } else if (answer.failureTag.value === 'question_not_open') {
    toast.add({ title: 'Already settled', description: 'That Question was answered elsewhere.', icon: 'i-lucide-info' })
    emit('resolved')
  }
}

const decideMemory = async (accept: boolean) => {
  const memoryId = props.item.memory?.id

  if (memoryId === undefined || memory.pending.value) return

  accepting.value = accept
  const recorded = await memory.run({ workspaceId: props.workspaceId, memoryId, accept })
  accepting.value = undefined

  if (recorded) {
    toast.add({ title: accept ? 'Memory accepted' : 'Memory rejected', icon: 'i-lucide-check' })
    emit('resolved')
  }
}

const focusWords = () => root.value?.querySelector<HTMLTextAreaElement>('textarea')?.focus()

const refused = (reason: string) => toast.add({ title: reason, icon: 'i-lucide-info', color: 'neutral' })

/** A: approve the ChangeRequest, take the recommended answer or accept the Memory. */
const approve = () => {
  const action = actions.value.approve

  if (!action.enabled) return refused(action.reason)

  switch (props.item.kind) {
    case 'change_request':
      return void approval.value?.approve()
    case 'memory':
      return void decideMemory(true)
    default:
      return action.answer === undefined ? undefined : void answerWith(action.answer)
  }
}

/** R: request changes to the ChangeRequest, refine the plan, answer in words or reject the Memory. */
const requestChanges = () => {
  const action = actions.value.changes

  if (!action.enabled) return refused(action.reason)

  switch (props.item.kind) {
    case 'change_request':
      return void approval.value?.requestChanges()
    case 'memory':
      return void decideMemory(false)
    default:
      return action.answer === undefined ? focusWords() : void answerWith(action.answer)
  }
}

defineExpose({ approve, requestChanges })
</script>

<template>
  <article ref="root" class="space-y-4" :aria-label="item.title">
    <header class="space-y-2">
      <div class="flex flex-wrap items-center gap-2 text-sm text-muted">
        <ULink v-if="item.task" :to="taskPath(item.task.key)" class="text-primary hover:underline">
          {{ item.task.key }} {{ item.task.title }}
        </ULink>
        <span v-else>No Task</span>
        <span aria-hidden="true">·</span>
        <ULink v-if="item.run" :to="`/runs/${encodeURIComponent(item.run.id)}`" class="text-primary hover:underline">
          {{ item.run.loopTitle }} Run
        </ULink>
        <span v-else>No Run</span>
      </div>
      <h2 class="text-lg font-semibold text-highlighted whitespace-pre-wrap">{{ item.kind === 'memory' ? 'Proposed Memory' : item.title }}</h2>
      <p class="text-sm text-muted">
        Asked by {{ item.askedBy.name }}<template v-if="item.askedBy.onBehalfOf"> for {{ item.askedBy.onBehalfOf }}</template>
        · <CommonTimestamp :at="item.askedAt" />
      </p>
    </header>

    <RunsChangeRequestApproval
      v-if="item.kind === 'change_request' && item.changeRequest"
      ref="approval"
      :change-request-id="item.changeRequest.id"
      :workspace-id="workspaceId"
      :awaited-head="item.changeRequest.head"
      @recorded="emit('resolved')"
    />

    <template v-else-if="view">
      <QuestionsQuestionForm :key="view.id" :view="view" :pending="answer.pending.value" @answer="answerWith" />
      <UAlert v-if="answer.failure.value" color="error" variant="soft" title="That answer was not taken" :description="answer.failure.value" role="alert" />
    </template>

    <template v-else-if="item.memory">
      <blockquote class="text-sm whitespace-pre-wrap">{{ item.memory.content }}</blockquote>
      <div class="flex flex-wrap gap-2">
        <CommonShortcutTip text="Accept" :keys="['a']">
          <UButton
            icon="i-lucide-check"
            label="Accept"
            color="success"
            :loading="accepting === true"
            :disabled="accepting !== undefined"
            :title="accepting === false ? 'Wait for the rejection to be recorded' : undefined"
            @click="decideMemory(true)"
          />
        </CommonShortcutTip>
        <CommonShortcutTip text="Reject" :keys="['r']">
          <UButton
            icon="i-lucide-x"
            label="Reject"
            color="error"
            variant="soft"
            :loading="accepting === false"
            :disabled="accepting !== undefined"
            :title="accepting === true ? 'Wait for the acceptance to be recorded' : undefined"
            @click="decideMemory(false)"
          />
        </CommonShortcutTip>
      </div>
      <UAlert v-if="memory.failure.value" color="error" variant="soft" title="The review was not recorded" :description="memory.failure.value" role="alert" />
    </template>

    <div class="flex flex-wrap gap-2">
      <CommonShortcutTip v-if="(item.kind === 'plan' || item.kind === 'question') && !view" :text="actions.approve.label" :keys="['a']">
        <UButton
          icon="i-lucide-check"
          :label="actions.approve.label"
          size="sm"
          :disabled="!actions.approve.enabled || answer.pending.value"
          :title="!actions.approve.enabled ? actions.approve.reason : answer.pending.value ? 'Wait for your answer to be sent' : undefined"
          @click="approve"
        />
      </CommonShortcutTip>
      <CommonShortcutTip v-if="(item.kind === 'plan' || item.kind === 'question') && !view" :text="actions.changes.label" :keys="['r']">
        <UButton
          icon="i-lucide-message-square"
          :label="actions.changes.label"
          size="sm"
          color="neutral"
          variant="outline"
          :disabled="!actions.changes.enabled || answer.pending.value"
          :title="!actions.changes.enabled ? actions.changes.reason : answer.pending.value ? 'Wait for your answer to be sent' : undefined"
          @click="requestChanges"
        />
      </CommonShortcutTip>
      <CommonShortcutTip text="Open" :keys="['o']">
        <UButton
          :icon="actions.open.external ? 'i-lucide-external-link' : 'i-lucide-arrow-right'"
          label="Open"
          size="sm"
          color="neutral"
          variant="ghost"
          :to="actions.open.to"
          :target="actions.open.external ? '_blank' : undefined"
        />
      </CommonShortcutTip>
      <CommonShortcutTip text="Skip" :keys="['s']">
        <UButton icon="i-lucide-skip-forward" label="Skip" size="sm" color="neutral" variant="ghost" @click="emit('skip')" />
      </CommonShortcutTip>
    </div>
  </article>
</template>
