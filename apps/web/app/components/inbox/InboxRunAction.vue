<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import type { InboxItem, RunActionSummary } from '@kitman/core'
import * as Exit from 'effect/Exit'
import { runnerStateExactTime, runnerStateLabel, runnerStateTone } from '~~/shared/types/runner-operations'
import {
  answerRunAtom,
  changeRequestsAtom,
  inboxRunAtom,
  runnersAtom,
  takeRunActionAtom
} from '~/utils/inbox-atoms'
import { awaitedApproval } from '~/utils/change-request-approval'
import { runnersFor } from '~/utils/inbox-view'
import { questionSource, questionView, type QuestionView } from '~/utils/questionnaire'
import { failureCode, failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import { reusedDescription } from '~/utils/task-runs'

const props = defineProps<{
  workspaceId: string
  userId: string
  runId: string
  action: NonNullable<InboxItem['action']>
  changeRequestUrl?: string
  /** A Task pane below offers "Start run" for another Loop. */
  onTask: boolean
  /** The Task the Run works on, as the Inbox item names it. */
  task?: { readonly taskKey?: string; readonly title: string }
  /** The Run's Loop, as the Inbox item names it. */
  loopTitle?: string
}>()

const emit = defineEmits<{ answered: [questionId: string] }>()

const now = useNow({ interval: 60_000 })

const run = useAtomValue(() => inboxRunAtom(props.runId))

const newWork = useNewWork()

const view = computed(() => readView(run.value))

const shown = computed(() => readValue(view.value)?.shown)

const questions = computed(() => shown.value?.questions.filter(question => question.status === 'open') ?? [])

const retries = computed(() => readValue(view.value)?.actions.items.filter(action => action.kind !== 'stop' && action.kind !== 'pause') ?? [])

const retryVariant = useMainActionVariant(
  () => props.action === 'retry' && retries.value.some(retryAction => retryAction.kind === 'resume')
)

const reviewVariant = useMainActionVariant(() => props.action === 'review' && shown.value !== undefined)

const teamId = computed(() => shown.value?.run.teamId)

const headingId = useId()

const actionLabel = computed(
  () =>
    ({ answer: 'Answer', retry: 'Retry', review: 'Review', decide: 'Decide', runner_offline: 'Find a Runner', start: 'Start' })[
      props.action
    ]
)

const loopTitle = computed(() => props.loopTitle ?? shown.value?.header.loopTitle)

const runners = useAtomValue(() => runnersAtom(props.action === 'runner_offline' ? props.workspaceId : ''))

const eligible = computed(() => runnersFor(readValue(readView(runners.value))?.items ?? [], teamId.value))

const changeRequests = useAtomValue(() => changeRequestsAtom(props.action === 'review' ? (teamId.value ?? '') : ''))

const changeRequest = computed(() =>
  (readValue(readView(changeRequests.value))?.items ?? []).find(
    candidate => candidate.url === props.changeRequestUrl || candidate.createdByActorId === `run:${props.runId}`
  )
)

/** The ChangeRequest, and head, the Run waits on a person to approve, else the ChangeRequest the item is about. */
const approvalFor = computed((): { readonly changeRequestId: string; readonly head?: string } | undefined => {
  if (props.action !== 'review') return undefined

  const awaited = shown.value === undefined ? undefined : awaitedApproval(shown.value)

  if (awaited !== undefined) return awaited

  return changeRequest.value === undefined ? undefined : { changeRequestId: changeRequest.value.id }
})

const registry = injectRegistry()

const reload = () => registry.refresh(inboxRunAtom(props.runId))

const answerRun = useAtomSet(() => answerRunAtom, { mode: 'promiseExit' })

const takeAction = useAtomSet(() => takeRunActionAtom, { mode: 'promiseExit' })

const pending = ref<string>()

const failure = ref('')

/** The offer its Task's blockers refused, and whether it was asked fresh. */
const blockedAction = ref<{ readonly action: RunActionSummary; readonly fresh?: true }>()

/** The offer whose Build was already going on the Task, and that Build. */
const reusedBuild = ref<{ readonly action: RunActionSummary; readonly runId: string }>()

const settle = async (key: string, write: () => Promise<Exit.Exit<unknown, unknown>>) => {
  if (pending.value !== undefined) return false

  pending.value = key
  failure.value = ''
  blockedAction.value = undefined
  reusedBuild.value = undefined

  const exit = await write()

  pending.value = undefined

  if (Exit.isFailure(exit)) failure.value = failureMessage(exit.cause)

  return Exit.isSuccess(exit)
}

const questionViews = computed(() => {
  const read = shown.value

  return read === undefined
    ? []
    : questions.value.map(question => questionView(question, questionSource(read, question.stepKey, props.task)))
})

const answer = async (view: QuestionView, value: string) => {
  const done = await settle(view.id, () =>
    answerRun({ userId: props.userId, runId: props.runId, question: view.id, value })
  )

  if (done) emit('answered', view.id)

  return done
}

const retry = (action: RunActionSummary, ask: { readonly overrideBlockers?: true; readonly fresh?: true } = {}) =>
  settle(action.id, async () => {
    const exit = await takeAction({
      userId: props.userId,
      runId: props.runId,
      action: { id: action.id, kind: action.kind },
      ...ask
    })

    if (Exit.isFailure(exit) && failureCode(exit.cause) === 'task_blocked')
      blockedAction.value = { action, ...(ask.fresh === undefined ? undefined : { fresh: ask.fresh }) }

    if (Exit.isSuccess(exit) && exit.value?.reused === true)
      reusedBuild.value = { action, runId: exit.value.run.id }

    return exit
  })
</script>

<template>
  <section class="kitman-inbox-action space-y-3" :aria-labelledby="headingId">
    <h2 :id="headingId" class="text-sm font-semibold text-highlighted">
      {{ actionLabel }} · {{ loopTitle === undefined ? 'Run' : `${loopTitle} Run` }}
      <span class="font-mono">…{{ runId.slice(-6) }}</span>
    </h2>
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading the Run">
      <USkeleton class="h-10" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Run could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <template v-else>
      <template v-if="action === 'answer'">
        <QuestionsQuestionnaire :questions="questionViews" :submit="answer" />
      </template>

      <template v-else-if="action === 'retry'">
        <p v-if="shown?.run.failureSummary" class="text-sm text-error">{{ shown.run.failureSummary }}</p>
        <div class="flex flex-wrap items-center gap-2">
          <UButton
            v-for="retryAction in retries"
            :key="retryAction.id"
            :label="retryAction.kind === 'resume' ? 'Retry' : retryAction.title"
            :icon="retryAction.kind === 'resume' ? 'i-lucide-rotate-ccw' : 'i-lucide-arrow-right'"
            :variant="retryAction.kind === 'resume' ? retryVariant : 'soft'"
            size="sm"
            :loading="pending === retryAction.id"
            :disabled="pending !== undefined"
            :title="pending !== undefined && pending !== retryAction.id ? 'Wait for the other retry to start' : undefined"
            @click="retry(retryAction)"
          />
          <UButton
            v-if="!onTask"
            icon="i-lucide-play"
            label="New run"
            color="neutral"
            variant="outline"
            size="sm"
            @click="newWork = { what: 'run' }"
          />
        </div>
        <p v-if="retries.length === 0" class="text-sm text-muted">This Run offers no retry.</p>
        <p v-if="onTask" class="text-sm text-muted">Or start another Loop with Start run on the Task below (R).</p>
      </template>

      <template v-else-if="action === 'review'">
        <div class="flex flex-wrap items-center gap-2">
          <UButton
            :to="changeRequest?.url ?? changeRequestUrl ?? `/runs/${encodeURIComponent(runId)}`"
            target="_blank"
            icon="i-lucide-git-pull-request"
            :label="changeRequest?.title ?? 'Open the ChangeRequest'"
            :variant="reviewVariant"
            size="sm"
          />
          <UBadge v-if="changeRequest" :label="changeRequest.status" color="neutral" variant="subtle" />
        </div>
        <CommonMainActionScope taken>
          <RunsChangeRequestApproval
            v-if="approvalFor"
            :key="approvalFor.changeRequestId"
            :change-request-id="approvalFor.changeRequestId"
            :awaited-head="approvalFor.head"
            :workspace-id="workspaceId"
          />
        </CommonMainActionScope>
      </template>

      <template v-else-if="action === 'runner_offline'">
        <p class="text-sm text-muted">No Runner that could take this Run is online.</p>
        <ul v-if="eligible.length" class="divide-y divide-default text-sm" aria-label="Runners that could take the Run">
          <li v-for="runner in eligible" :key="runner.id" class="flex flex-wrap items-center gap-2 py-1.5">
            <span class="font-medium">{{ runner.name }}</span>
            <UBadge
              :label="runner.status === 'disabled' ? 'Disabled' : runnerStateLabel(runner, { now })"
              :title="runner.status === 'disabled' ? undefined : runnerStateExactTime(runner)"
              :color="runnerStateTone(runner)"
              variant="subtle"
              size="sm"
            />
            <span v-if="runner.lastHeartbeatAt" class="ms-auto text-xs text-muted">
              Last seen <CommonTimestamp :at="runner.lastHeartbeatAt" />
            </span>
          </li>
        </ul>
        <p v-else class="text-sm text-muted">No Runner can take Runs here yet.</p>
        <UButton
          to="/runners"
          icon="i-lucide-server"
          label="Runner settings"
          color="neutral"
          variant="outline"
          size="sm"
        />
      </template>
      <UAlert
        v-if="failure"
        color="error"
        variant="soft"
        title="That did not work"
        :description="failure"
        role="alert"
        :actions="
          blockedAction === undefined
            ? []
            : [
                {
                  label: 'Start anyway',
                  color: 'neutral',
                  variant: 'outline',
                  onClick: () => {
                    const blocked = blockedAction as { action: RunActionSummary; fresh?: true }

                    return retry(blocked.action, { ...(blocked.fresh === undefined ? undefined : { fresh: blocked.fresh }), overrideBlockers: true })
                  }
                }
              ]
        "
      />
      <UAlert
        v-if="reusedBuild"
        color="info"
        variant="soft"
        title="Its Task already has a Build running"
        :description="reusedDescription(reusedBuild.runId)"
        :actions="[
          { label: 'Open the Run', color: 'neutral', variant: 'outline', to: `/runs/${encodeURIComponent(reusedBuild.runId)}` },
          {
            label: 'Start a fresh one',
            color: 'neutral',
            variant: 'outline',
            onClick: () => retry((reusedBuild as { action: RunActionSummary }).action, { fresh: true })
          }
        ]"
      />
    </template>
  </section>
</template>
