<script setup lang="ts">
import { useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { failureCode, failureMessage, invalidateKeysAtom, readValue, readView } from '~/utils/kitman-atoms'
import { questionView, type QuestionView } from '~/utils/questionnaire'
import { answerTaskQuestionAtom, taskKeys, taskRunsAtom } from '~/utils/task-atoms'
import { listedFailure } from '~/utils/run-list'
import { currentRun, taskRunStatus } from '~/utils/task-runs'

const props = defineProps<{ workspaceId: string; task: TeamTask }>()

const runs = useAtomValue(() => taskRunsAtom(props.workspaceId)(props.task.id))

const view = computed(() => readView(runs.value))

const items = computed(() => readValue(view.value)?.items ?? [])

const current = computed(() => currentRun(items.value))

const earlier = computed(() => items.value.filter(item => item !== current.value))

const changeRequests = computed(() => readValue(view.value)?.changeRequests ?? [])

const invalidate = useAtomSet(() => invalidateKeysAtom)

const reload = () => invalidate([taskKeys.runs(props.task.id)])

const { live } = useRunLiveRefresh({
  workspaceId: computed(() => props.workspaceId),
  teamId: computed(() => undefined),
  runIds: computed(() => items.value.map(item => item.run.id)),
  newRunsOf: computed(() => [props.task.id]),
  refresh: reload
})

const runPath = (runId: string, anchor?: string) =>
  `/runs/${encodeURIComponent(runId)}${anchor === undefined ? '' : `#${anchor}`}`

const questionViews = computed(() => {
  const run = current.value

  return run === undefined
    ? []
    : run.questions
        .filter(question => question.status === 'open')
        .map(question =>
          questionView(question, { loop: run.loop.title, runTo: runPath(run.run.id), stepKey: question.stepKey })
        )
})

const answer = useAtomSet(() => answerTaskQuestionAtom, { mode: 'promiseExit' })

const toast = useToast()

/** Answers one Question; false when it was refused, so the questionnaire stays on it. */
async function send(view: QuestionView, value: string) {
  const exit = await answer({
    workspaceId: props.workspaceId,
    taskId: props.task.id,
    runId: view.runId,
    question: view.id,
    value,
    idempotencyKey: crypto.randomUUID()
  })

  if (Exit.isSuccess(exit)) {
    toast.add({ title: 'Answer sent', color: 'success', icon: 'i-lucide-check' })

    return true
  }

  if (failureCode(exit.cause) === 'question_not_open') {
    toast.add({ title: 'Already settled', description: 'That Question was answered elsewhere or took its default.', icon: 'i-lucide-info' })
    reload()

    return true
  }

  toast.add({ title: 'The answer was not sent', description: failureMessage(exit.cause), color: 'error', icon: 'i-lucide-circle-alert' })

  return false
}
</script>

<template>
  <section class="kitman-task-runs space-y-3" aria-labelledby="task-runs-heading">
    <div class="flex flex-wrap items-center gap-2">
      <h2 id="task-runs-heading">Runs</h2>
      <span v-if="items.length" class="text-xs text-muted">{{ live ? 'Live' : 'Not live: refresh to see changes' }}</span>
    </div>

    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Runs">
      <USkeleton class="h-16" />
      <USkeleton class="h-8" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Runs could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <p v-else-if="current === undefined" class="text-sm text-muted">
      No Run yet. Start one to hand this Task to agents.
    </p>
    <template v-else>
      <UAlert
        v-if="view.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        title="Showing the Runs as last read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      />
      <article class="kitman-task-run-current space-y-3" aria-label="Current Run">
        <div class="flex flex-wrap items-center gap-2">
          <span role="status"><RunsRunStatusPill :status="taskRunStatus(task.key, items, current)" /></span>
          <RunsRunMiniGraph v-if="current.miniGraph.length > 0" :states="current.miniGraph" />
          <NuxtLink :to="runPath(current.run.id)" class="font-medium hover:underline">{{ current.loop.title }}</NuxtLink>
          <UBadge v-if="current.loop.outcome" :label="current.loop.outcome" color="neutral" variant="outline" size="sm" />
          <CommonTimestamp :at="current.run.createdAt" class="ms-auto text-xs text-muted" />
        </div>
        <p v-if="current.run.failureSummary" class="text-sm text-error">{{ listedFailure(current.run.failureSummary) }}</p>

        <QuestionsQuestionnaire v-if="questionViews.length" :questions="questionViews" :submit="send" />

        <ul class="flex flex-wrap gap-x-4 gap-y-1 text-sm" aria-label="Links">
          <li v-for="changeRequest in changeRequests" :key="changeRequest.id">
            <ULink :to="changeRequest.url" target="_blank" class="inline-flex items-center gap-1 hover:underline">
              <UIcon name="i-lucide-git-pull-request" class="size-4" aria-hidden="true" />
              {{ changeRequest.title }} ({{ changeRequest.status }})
            </ULink>
          </li>
          <li>
            <NuxtLink :to="runPath(current.run.id, 'run-evidence-heading')" class="inline-flex items-center gap-1 hover:underline">
              <UIcon name="i-lucide-shield-check" class="size-4" aria-hidden="true" />
              Evidence ({{ current.evidence }})
            </NuxtLink>
          </li>
          <li v-for="artifact in current.artifacts" :key="artifact.id">
            <NuxtLink :to="runPath(current.run.id, `artifact-${artifact.id}`)" class="inline-flex items-center gap-1 hover:underline">
              <UIcon name="i-lucide-file-text" class="size-4" aria-hidden="true" />
              {{ artifact.title }}
            </NuxtLink>
          </li>
        </ul>
      </article>

      <div v-if="earlier.length" class="space-y-1">
        <h3 class="text-xs font-semibold text-muted">Earlier Runs</h3>
        <ol class="divide-y divide-default text-sm">
          <li v-for="item in earlier" :key="item.run.id" class="flex flex-wrap items-center gap-2 py-1.5">
            <RunsRunStatusPill :status="taskRunStatus(task.key, items, item)" />
            <RunsRunMiniGraph v-if="item.miniGraph.length > 0" :states="item.miniGraph" />
            <NuxtLink :to="runPath(item.run.id)" class="hover:underline">{{ item.loop.title }}</NuxtLink>
            <span v-if="item.loop.outcome" class="text-xs text-muted">{{ item.loop.outcome }}</span>
            <CommonTimestamp :at="item.run.createdAt" class="ms-auto text-xs text-muted" />
          </li>
        </ol>
      </div>
    </template>
  </section>
</template>
