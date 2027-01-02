import type { RunActorRef, RunAlignment, RunEvidence, RunShow, RunSteer, RunWaiting } from '@kitman/core'
import { queueWords } from '@kitman/core/run-queue'
import { forgeWaitWords, turnWords } from '@kitman/core/run-display'
import { stepFallbackWords } from '@kitman/core/step-fallback'
import { notAppliedReason } from '@kitman/core/target-date-answer'
import { LiveEventTypes } from '@kitman/core/browser'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { shownAnswer } from './plan-review'

/** How the Run page says what the Mission's PM did with a work Run's Question. */
const pmDecisionOf = (question: RunShow['questions'][number]) => {
  if (question.pmAnswer !== undefined) return { pm: `Answered by the PM: ${question.pmAnswer.reason}` }

  if (question.pm?.handedOnByRunId !== undefined)
    return { pm: `Handed on by the PM, recommending ${question.pm.recommendation}: ${question.pm.reason}` }

  if (question.pmPassed !== undefined) return { pm: `Handed to a person: ${question.pmPassed.reason}` }

  return undefined
}

const notAppliedOf = ({ resolutionOutcome }: RunShow['questions'][number]) => {
  const notApplied = notAppliedReason(resolutionOutcome)

  return notApplied === undefined ? undefined : { notApplied }
}

/** An Output field shown as what the agent asserts, apart from evidence. */
export type OutputClaim = { readonly field: string; readonly value: string }

export type RunTimelineEntry = { readonly key: string; readonly at: string } & (
  | {
      readonly kind: 'step'
      readonly name: string
      readonly status: string
      readonly durationMs: number | undefined
      readonly attempts: number
      readonly fallback?: string
      readonly claims: readonly OutputClaim[]
    }
  | { readonly kind: 'activity'; readonly name: string; readonly status: string }
  | {
      readonly kind: 'question'
      readonly questionId: string
      readonly name: string
      readonly prompt: string
      readonly options: readonly string[] | undefined
      readonly open: boolean
      readonly answer: string | undefined
      /** Why Kitman could not carry the answer out. */
      readonly notApplied?: string
      /** What the Mission's PM did with it: answered it, or handed it on with its recommendation. */
      readonly pm?: string
    }
  | { readonly kind: 'child'; readonly runId: string; readonly name: string; readonly status: string }
  | { readonly kind: 'artifact'; readonly title: string; readonly artifactKind: string; readonly text: string }
  | {
      readonly kind: 'steer'
      readonly text: string
      readonly status: string
      readonly step: string | undefined
      readonly sender: RunActorRef | undefined
    }
  | { readonly kind: 'event'; readonly type: string; readonly actor: RunActorRef | undefined }
)

const claimValue = (value: JsonValue) => (RuntimeType.isString(value) ? value : JSON.stringify(value))

export const outputClaims = (output: JsonValue | undefined): readonly OutputClaim[] => {
  if (output === undefined || output === null) return []

  if (!RuntimeType.isJsonObject(output)) return [{ field: 'output', value: claimValue(output) }]

  return Object.entries(output).map(([field, value]) => ({ field, value: claimValue(value) }))
}

const durationOf = (startedAt: string, completedAt: string | undefined) =>
  completedAt === undefined ? undefined : Date.parse(completedAt) - Date.parse(startedAt)

/** The Run's journal, Questions, those open below it, steers, Child Runs, artifacts and RunEvents as one list, oldest first. */
export const runTimeline = (shown: RunShow): readonly RunTimelineEntry[] => {
  const entries: RunTimelineEntry[] = [
    ...shown.events.map(event => ({
      kind: 'event' as const,
      key: event.id,
      at: event.occurredAt,
      type: event.type,
      actor: event.actor
    })),
    ...shown.activities.map(activity => ({
      kind: 'activity' as const,
      key: `${activity.name}/${activity.attempt}`,
      at: activity.recordedAt,
      name: activity.name,
      status: activity.status
    })),
    ...shown.steps.map(step => ({
      kind: 'step' as const,
      key: step.name,
      at: step.startedAt,
      name: step.name,
      status: step.status,
      durationMs: durationOf(step.startedAt, step.completedAt),
      attempts: step.attempts.length,
      ...(step.fallback === undefined ? undefined : { fallback: stepFallbackWords(step.fallback) }),
      claims: outputClaims(step.output === undefined ? undefined : RuntimeType.toJsonValue(step.output))
    })),
    ...[
      ...shown.questions.map(question => ({ name: question.stepKey, question })),
      ...(shown.questionsBelow ?? []).map(({ name, question }) => ({ name: `${name} › ${question.stepKey}`, question }))
    ].map(({ name, question }) => ({
      kind: 'question' as const,
      key: question.id,
      at: question.createdAt,
      questionId: question.id,
      name,
      prompt: question.prompt,
      options: question.decision?.options?.map(option => option.label) ?? question.options,
      open: question.status === 'open',
      answer: question.answer === undefined ? undefined : shownAnswer(question, question.answer),
      ...notAppliedOf(question),
      ...pmDecisionOf(question)
    })),
    ...shown.artifacts.map(artifact => ({
      kind: 'artifact' as const,
      key: artifact.id,
      at: artifact.createdAt,
      title: artifact.title,
      artifactKind: artifact.kind,
      text: artifact.text
    })),
    ...shown.steers.map(steer => ({
      kind: 'steer' as const,
      key: steer.id,
      at: steer.createdAt,
      text: steer.text,
      status: steer.delivery,
      step: steer.step,
      sender: steer.sender
    })),
    ...shown.children.map(child => ({
      kind: 'child' as const,
      key: child.runId,
      at: child.createdAt,
      runId: child.runId,
      name: child.name,
      status: child.status
    }))
  ]

  return entries.sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
}

/** Who an actor is, in words: a person by name, or what kind of actor it is. */
export const actorWords = (actor: RunActorRef, nameOf: (userId: string) => string | undefined) => {
  switch (actor.actorType) {
    case 'human':
      return nameOf(actor.actorId) ?? actor.actorId
    case 'delegated_agent':
      return actor.delegatedByUserId === undefined
        ? 'an agent'
        : `an agent for ${nameOf(actor.delegatedByUserId) ?? actor.delegatedByUserId}`
    case 'agent':
      return 'an agent'
    case 'runner':
      return 'a Runner'
  }
}

/** Where a steer stands: queued, delivered to its agent, or failed because the Session ended first. */
export const steerDeliveryWords = (steer: Pick<RunSteer, 'delivery' | 'step'>) => {
  switch (steer.delivery) {
    case 'queued':
      return steer.step === undefined
        ? 'Queued: the next agent Step gets it when it starts.'
        : `Queued for the live agent in ${steer.step}.`
    case 'delivered':
      return `Delivered to the agent${steer.step === undefined ? '' : ` in ${steer.step}`}.`
    case 'failed':
      return `Failed: the agent${steer.step === undefined ? '' : ` in ${steer.step}`} did not get the note.`
  }
}

/** One thing a Run waits on, as a list row shows it. */
export const runWaitingLine = (waiting: RunWaiting) =>
  waiting.kind === 'queue'
    ? waiting.quotaUntil !== undefined
      ? `${waiting.name}: ${queueWords(waiting)}`
      : `${waiting.unrunnable === undefined && waiting.updating === undefined && waiting.diskLow === undefined && waiting.hostPressure === undefined && waiting.givenBack === undefined ? 'queued' : 'waiting'}: ${queueWords(waiting)}`
    : (forgeWaitWords(waiting) ?? `waiting on ${waiting.kind} ${waiting.name}`)

export const runWaitingReasons = (shown: RunShow) =>
  shown.waiting.map(waiting => {
    switch (waiting.kind) {
      case 'step':
        return `Agent Step ${waiting.name}`
      case 'question':
        return `An answer to ${waiting.name}`
      case 'child':
        return `Child Run ${waiting.name}`
      case 'clock':
        return forgeWaitWords(waiting) ?? `Clock ${waiting.name} until ${waiting.firesAt}`
      case 'event':
        return `Event ${waiting.event} for ${waiting.name} until ${waiting.timesOutAt}`
      case 'verification':
        return `Verification ${waiting.name} on a Runner`
      case 'conversation':
        return `${waiting.attached ? 'A session attached to' : 'The person who started the Run to attach to'} ${waiting.name}`
      case 'claim':
        return `${turnWords(waiting)}, for ${waiting.name}`
      case 'queue':
        if (waiting.quotaUntil !== undefined) return `Quota for ${waiting.name}: ${queueWords(waiting)}`

        if (waiting.unrunnable === undefined && waiting.updating !== undefined)
          return `A Runner to update for ${waiting.name}: ${queueWords(waiting)}`

        if (waiting.unrunnable === undefined && waiting.diskLow !== undefined)
          return `Free disk space on a Runner for ${waiting.name}: ${queueWords(waiting)}`

        if (waiting.unrunnable === undefined && waiting.hostPressure !== undefined)
          return `Host pressure on a Runner to subside for ${waiting.name}: ${queueWords(waiting)}`

        if (waiting.unrunnable === undefined && waiting.givenBack !== undefined)
          return `A Runner that finishes ${waiting.name}: ${queueWords(waiting)}`

        return `${waiting.unrunnable === undefined ? 'A Runner slot for' : 'A Runner that can run'} ${waiting.name}: ${queueWords(waiting)}`
    }
  })

/** The check's tests verify never ran: skipped on this tree while new, or while the baseline ran them. */
export const testsNeverRan = (check: Pick<RunEvidence, 'newNotRun' | 'skippedSinceBaseline'>) => [
  ...(check.newNotRun ?? []).map(test => `${test} (new)`),
  ...(check.skippedSinceBaseline ?? []).map(test => `${test} (ran on the base branch)`)
]

export const neverRanLabel = (count: number) => `${count} test${count === 1 ? '' : 's'} never ran`

/**
 * Evidence per `verify` Step and tree; a pre-existing failure does not fail the tree, and `neverRan` counts the tests
 * its passing checks do not vouch for.
 */
export const evidenceByStep = (evidence: readonly RunEvidence[]) =>
  [...Map.groupBy(evidence, entry => `${entry.step}\u0000${entry.tree}`).values()].flatMap(checks => {
    const [first] = checks

    return first === undefined
      ? []
      : [
          {
            step: first.step,
            tree: first.tree,
            revision: first.revision,
            passed: checks.every(check => check.status === 'passed' || check.preExisting),
            neverRan: checks.reduce((sum, check) => sum + testsNeverRan(check).length, 0),
            checks
          }
        ]
  })

const runChangeTypes: readonly string[] = [LiveEventTypes.RunStatusChanged, LiveEventTypes.RunStepChanged]

const runnerEligibilityTypes: readonly string[] = [
  LiveEventTypes.RunnerStatusChanged,
  LiveEventTypes.RunnerUpdated,
  LiveEventTypes.RunnerHeartbeatRecorded,
  LiveEventTypes.RunnerReplicaCreated,
  LiveEventTypes.RunnerReplicaStatusChanged,
  LiveEventTypes.RunnerReplicaHeartbeatRecorded
]

/** Whether a live event can change which Runners are online for a Run, and so block or unblock it. */
export const isRunnerEligibilityChange = (event: { readonly type: string }) =>
  runnerEligibilityTypes.includes(event.type)

type RunLiveEvent = { readonly type: string; readonly data: unknown; readonly taskid?: string }

const changedRunId = (event: RunLiveEvent) =>
  runChangeTypes.includes(event.type) &&
  RuntimeType.isObject(event.data) &&
  event.data !== null &&
  'runId' in event.data &&
  RuntimeType.isString(event.data.runId)
    ? event.data.runId
    : undefined

/** Whether a live event changes one of these Runs, or the status of a Run of one of `newRunsOf`'s Tasks, as a Run starting does. */
export const isRunLiveChange = (
  event: RunLiveEvent,
  runIds: readonly string[],
  options: { readonly newRunsOf?: readonly string[] } = {}
) => {
  if (isRunnerEligibilityChange(event)) return true
  const runId = changedRunId(event)

  return (
    runId !== undefined &&
    (runIds.includes(runId) ||
      (event.type === LiveEventTypes.RunStatusChanged &&
        event.taskid !== undefined &&
        options.newRunsOf?.includes(event.taskid) === true))
  )
}

/** These Runs and those above them, below the page's own. */
export const runsAndAbove = (parents: ReadonlyMap<string, string>, runIds: readonly string[]) => {
  const reached = new Set<string>()

  for (const start of runIds) {
    let runId: string | undefined = start

    while (runId !== undefined && parents.has(runId) && !reached.has(runId)) {
      reached.add(runId)
      runId = parents.get(runId)
    }
  }

  return [...reached]
}

/** A change invalidates the changed Run's overview and those above it, below the page's own. */
export const runsChangedBelow = (parents: ReadonlyMap<string, string>, events: readonly RunLiveEvent[]) =>
  events.some(isRunnerEligibilityChange)
    ? [...parents.keys()]
    : runsAndAbove(
        parents,
        events.flatMap(event => changedRunId(event) ?? [])
      )

/** The live scope a Run publishes to: its Team's, or the Workspace's when it has none. */
export const runLiveScope = (workspaceId: string, teamId: string | undefined) =>
  teamId === undefined ? { kind: 'workspace' as const, workspaceId } : { kind: 'team' as const, workspaceId, teamId }

export const alignmentLabel = {
  aligned: 'Aligned',
  not_aligned: 'Not aligned',
  unverified: 'Unverified'
} as const satisfies Record<RunAlignment['verdict'], string>

export const alignmentColor = {
  aligned: 'success',
  not_aligned: 'error',
  unverified: 'warning'
} as const satisfies Record<RunAlignment['verdict'], string>
