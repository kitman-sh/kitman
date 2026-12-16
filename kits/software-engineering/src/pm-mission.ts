import {
  action,
  defineLoop,
  type CaughtUpFailure,
  type CaughtUpQuestion,
  getMission,
  handOn,
  missionCatchUp,
  nextEvents,
  passTurn,
  pmRunOf,
  type RecordedEvent,
  retryRun,
  startGate
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import { flow } from 'effect/Function'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'

/** The Events about its Mission a PM's Child Run reads. */
export const missionEventTypes = [
  'mission.status_changed',
  'mission.lead_changed',
  'mission.vision_changed',
  'mission.completed',
  'mission.gate_ready',
  'mission.deploy_finished',
  'milestone.closed',
  'release.finished',
  'task.state_changed',
  'feedback.fixed',
  'run.failed',
  'run.question_asked'
] as const

/** A Task whose Build failed again after the PM retried it, for pm-nonconvergence to diagnose. */
export class DiagnosisNeeded extends Schema.TaggedClass<DiagnosisNeeded>()('DiagnosisNeeded', {
  taskId: Schema.String,
  runIds: Schema.Array(Schema.String)
}) {}

export const diagnosisNeededOf = ({ taskId, runId }: { readonly taskId: string; readonly runId: string }) =>
  new DiagnosisNeeded({ taskId, runIds: [runId] })

/** Failures only a person resolves: a refused approval, a declined human-only Question. */
const personOnly: ReadonlySet<string> = new Set(['ApprovalRefused', 'Unapproved', 'QuestionRefused'])

const buildLoop = 'build'

const text = flow(Schema.decodeUnknownOption(Schema.String), Option.getOrUndefined)

const integer = flow(Schema.decodeUnknownOption(Schema.Int), Option.getOrUndefined)

/**
 * A failed Build of the Mission: retried once, unless only a person can resolve why it failed; handed on to diagnosis
 * when a PM Run of the Mission, this one or one before a restart, retried the attempt that failed.
 */
const followFailedBuild = (missionId: string, data: RecordedEvent['data'], at: string) =>
  Effect.gen(function* () {
    const runId = text(data.runId)
    const taskId = text(data.taskId)

    if (text(data.loop) !== buildLoop || runId === undefined) return

    const attempt = integer(data.attempt) ?? 1
    const errorClass = text(data.errorClass) ?? 'unknown'
    const where = text(data.step) ?? text(data.stepKind) ?? 'the Run'
    const retriedBy = text(data.retriedByRunId)
    const run = { type: 'run' as const, id: runId }

    const retriedByPm =
      retriedBy !== undefined && (yield* pmRunOf(`pm_run:${runId}:${attempt}`, retriedBy, missionId)).pm

    if (retriedByPm) {
      if (taskId === undefined) return
      const needed = diagnosisNeededOf({ taskId, runId })

      yield* action(`handed_on:${runId}:${attempt}`, {
        v: 1,
        at,
        kind: 'handed_on',
        subject: { type: 'task', id: needed.taskId },
        reason: `Build ${runId} failed again after its retry, so its Task needs diagnosis`
      })

      return
    }

    if (personOnly.has(errorClass)) {
      yield* action(`not_retried:${runId}:${attempt}`, {
        v: 1,
        at,
        kind: 'not_retried',
        subject: run,
        reason: `Not retried: ${errorClass} in ${where} is for a person to resolve`
      })

      return
    }

    const reason = `Retried once after ${errorClass} in ${where}`

    const retried = yield* retryRun(`retry:${runId}:${attempt}`, runId, reason).pipe(
      Effect.as(true),
      Effect.catchTag('StepFailed', refused =>
        action(`not_retried:${runId}:${attempt}`, {
          v: 1,
          at,
          kind: 'not_retried',
          subject: run,
          reason: `Not retried: Kitman refused its retry: ${refused.reason}`
        }).pipe(Effect.as(false))
      )
    )

    if (retried) yield* action(`retried:${runId}:${attempt}`, { v: 1, at, kind: 'retried', subject: run, reason })
  })

/** Why the PM passes every work Run's Question it reads, until it can decide them. */
const passedReason = "Passed: the PM decides no work Run's Question yet"

/** The review Question a Plan Run asks of each revision of its plan. */
const planReviewName = /(^|\/)planReviewed\[\d+\]\/review$/

const planReviewHandOff = {
  kind: 'person_approval',
  recommendation:
    'Read what the plan reviewer still disputes at the end of the plan, request changes on each point you agree with, and approve once the plan reads right.',
  reason:
    'Handed on: approving a plan decides what gets built, so a person decides it, above all over points the plan reviewer still disputes, which no default approves.'
} as const

/** Hands a Plan Run's review Question on to a person with why, journaling `handed_on`: the PM approves no plan. */
const handOnPlanReview = (event: RecordedEvent, questionId: string) =>
  Effect.gen(function* () {
    const handed = yield* handOn(`hand_on:${questionId}`, questionId, planReviewHandOff).pipe(
      Effect.as(true),
      Effect.catchTag('StepFailed', () => Effect.succeed(false))
    )

    if (handed)
      yield* action(`handed_on:${questionId}`, {
        v: 1,
        at: event.occurredAt,
        kind: 'handed_on',
        subject: { type: 'question', id: questionId },
        reason: planReviewHandOff.reason
      })
  })

/**
 * Passes the PM's turn on a work Run's Question that `run.question_asked` announced, journaling `passed`, so no Question
 * waits on a PM that cannot decide it; a plan review it hands on to a person instead. A human-only Question has no turn;
 * one Kitman gave no turn, such as the PM's own, refuses the pass, and is left as it is.
 */
export const passWorkQuestion = (event: RecordedEvent) =>
  Effect.gen(function* () {
    const questionId = text(event.data.questionId)

    if (event.data.humanOnly === true || questionId === undefined) return

    if (planReviewName.test(text(event.data.name) ?? '')) return yield* handOnPlanReview(event, questionId)

    const passed = yield* passTurn(`pass:${questionId}`, questionId, passedReason).pipe(
      Effect.as(true),
      Effect.catchTag('StepFailed', () => Effect.succeed(false))
    )

    if (passed)
      yield* action(`passed:${questionId}`, {
        v: 1,
        at: event.occurredAt,
        kind: 'passed',
        subject: { type: 'question', id: questionId },
        reason: passedReason
      })
  })

/** Names one attempt's failure, so the catch-up pass and `run.failed` follow it once between them. */
const failureKey = (data: RecordedEvent['data']) => `${text(data.runId) ?? ''}:${integer(data.attempt) ?? 1}`

/** A failed Run from before the Child Run started, followed as its `run.failed` would be. */
const catchUpFailure = (missionId: string, failed: CaughtUpFailure) =>
  Effect.gen(function* () {
    const { occurredAt, ...data } = failed

    yield* action(`caught_up:${failed.runId}:${failed.attempt}`, {
      v: 1,
      at: occurredAt,
      kind: 'run.failed',
      subject: { type: 'run', id: failed.runId },
      reason: `Caught up on run.failed from before it started: ${failed.errorClass}`
    })
    yield* followFailedBuild(missionId, data, occurredAt)
  })

/** An open Question from before the Child Run started, read as its `run.question_asked` would be. */
const catchUpQuestion = (question: CaughtUpQuestion) =>
  action(`caught_up:question:${question.questionId}`, {
    v: 1,
    at: question.occurredAt,
    kind: 'run.question_asked',
    subject: { type: 'run', id: question.runId },
    reason: `Caught up on run.question_asked from before it started: Question ${question.questionId} is open`
  })

/** `refused`: the gate was ready, but not started; a change of lead may let it be. */
type GateState = 'unchecked' | 'refused' | 'moved'

/**
 * Moves the Mission's ready gate Task to pickup as the Run's Delivery Owner, journaling gate_started, or
 * gate_not_started with the gate's refusal. Succeeds with the gate's state after it: `unchecked` when it was not ready.
 */
export const startReadyGate = (name: string, missionId: string, at?: string) =>
  startGate(name, missionId).pipe(
    Effect.tap(started =>
      started._tag === 'Started'
        ? action(`gate_started:${name}`, {
            v: 1,
            ...(at === undefined ? undefined : { at }),
            kind: 'gate_started',
            subject: { type: 'task', id: started.taskId },
            reason: 'Moved its ready gate Task to pickup'
          })
        : Effect.void
    ),
    Effect.as<GateState>('moved'),
    Effect.catchTag('StepFailed', refused =>
      action(`gate_not_started:${name}`, {
        v: 1,
        ...(at === undefined ? undefined : { at }),
        kind: 'gate_not_started',
        subject: { type: 'mission', id: missionId },
        reason: `Not started: ${refused.reason}`
      }).pipe(Effect.as<GateState>(refused.code === 'gate_not_ready' ? 'unchecked' : 'refused'))
    )
  )

const Input = Schema.Struct({
  missionId: Schema.String.annotate({ description: 'The Mission this Child Run drives.' }),
  after: Schema.optional(Schema.Int).annotate({
    description: "The Event cursor its PM read up to when it started it; it reads its Mission's Events after it."
  })
})

const Output = Schema.Struct({
  missionId: Schema.String.annotate({ description: 'The Mission it drove.' }),
  status: Schema.Literal('completed').annotate({ description: 'It ends only once its Mission completed.' }),
  reason: Schema.String.annotate({ description: 'Why it ended.' })
})

const DeployStatus = Schema.Literals(['pending', 'succeeded', 'failed', 'canceled'])

const ReleaseDeploy = Schema.Struct({
  runId: Schema.String,
  deployIds: Schema.Array(Schema.String),
  status: DeployStatus
})

/** The `release.finished` data the PM classifies on. */
const ReleaseFinished = Schema.Struct({
  runId: Schema.String,
  outcome: Schema.String,
  tag: Schema.optional(Schema.String),
  failure: Schema.optional(Schema.String),
  deploys: Schema.optional(Schema.Array(ReleaseDeploy))
})

/** The `mission.deploy_finished` data the PM waits on, with `runId` its Release's Run. */
const DeployFinished = Schema.Struct({
  runId: Schema.String,
  deployRunId: Schema.String,
  deployIds: Schema.Array(Schema.String),
  status: DeployStatus
})

/** A Release that published no tag. */
export const ReleaseFailed = Schema.TaggedStruct('ReleaseFailed', {
  runId: Schema.String,
  published: Schema.Literal(false)
})

/** A published Release with a Deploy that failed or was canceled. */
export const DeployFailed = Schema.TaggedStruct('DeployFailed', {
  runId: Schema.String,
  tag: Schema.String,
  deployIds: Schema.Array(Schema.String)
})

export type ReleaseClassification =
  | typeof ReleaseFailed.Type
  | typeof DeployFailed.Type
  | { readonly _tag: 'ReleaseChecked'; readonly runId: string; readonly tag: string; readonly deploys: number }
  | { readonly _tag: 'DeployPending'; readonly runId: string }

type ReleaseState = {
  readonly runId: string
  readonly tag: string
  readonly deploys: Map<string, typeof ReleaseDeploy.Type>
}

/** How a published Release stands by its Deploys. */
const classifyPublished = (release: ReleaseState): ReleaseClassification => {
  const deploys = [...release.deploys.values()]

  if (deploys.some(deploy => deploy.status === 'pending')) return { _tag: 'DeployPending', runId: release.runId }

  const failed = deploys.filter(deploy => deploy.status === 'failed' || deploy.status === 'canceled')

  if (failed.length > 0)
    return DeployFailed.make({
      runId: release.runId,
      tag: release.tag,
      deployIds: failed.flatMap(deploy => (deploy.deployIds.length > 0 ? deploy.deployIds : [deploy.runId]))
    })

  return { _tag: 'ReleaseChecked', runId: release.runId, tag: release.tag, deploys: deploys.length }
}

/** Journals a classification that is settled; a pending one journals nothing. */
const journalClassification = (name: string, at: string, classified: ReleaseClassification) => {
  const subject = { type: 'release' as const, id: classified.runId }

  switch (classified._tag) {
    case 'DeployPending':
      return Effect.void
    case 'ReleaseChecked':
      return action(name, {
        v: 1,
        at,
        kind: 'release_checked',
        subject,
        reason:
          classified.deploys === 0
            ? `Released ${classified.tag}; no deploys`
            : `Released ${classified.tag}; every deploy succeeded`
      })
    // Until pm-release-failure takes them, failures are only handed on.
    case 'ReleaseFailed':
      return action(name, { v: 1, at, kind: 'handed_on', subject, reason: 'ReleaseFailed: it published no tag' })
    case 'DeployFailed':
      return action(name, {
        v: 1,
        at,
        kind: 'handed_on',
        subject,
        reason: `DeployFailed: ${classified.tag} deploys ${classified.deployIds.join(', ')} failed or were canceled`
      })
  }
}

const decodeReleaseFinished = Schema.decodeUnknownOption(ReleaseFinished)

const decodeDeployFinished = Schema.decodeUnknownOption(DeployFinished)

/** Journals an Event the Child Run read, as an action about its Mission. */
const observed = (missionId: string, event: RecordedEvent) =>
  action(`event:${event.sequence}`, {
    v: 1,
    at: event.occurredAt,
    kind: event.type,
    subject: { type: 'mission', id: missionId },
    reason: `Read ${event.type}`
  })

/**
 * One Mission under a PM, as a Child Run of its PM Loop Run: it reads its Mission's Events and journals each as an
 * action, and ends once it has handled `mission.completed`. Pausing the Mission pauses it, with the Events it has not
 * read yet left for when it resumes.
 */
export default defineLoop({
  id: 'pm-mission',
  version: '1.0.0',
  title: 'PM Mission',
  description:
    "Drives one Mission for its PM, as a Child Run of the PM's Run, until the Mission completes, retrying each failed Build once.",
  intent: {
    goal: "Follow one Mission's Events for its PM until it completes.",
    doneWhen: ["The Output's `status` is `completed`, and its `reason` says it handled its Mission's completion."]
  },
  input: Input,
  output: Output,
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: input =>
    Effect.gen(function* () {
      const missionId = input.missionId
      let after = input.after ?? 0
      const waiting = new Map<string, ReleaseState>()
      let gate: GateState = 'unchecked'

      if ((yield* getMission('mission', missionId)).gateReady) gate = yield* startReadyGate('gate:start', missionId)

      const caughtUp = yield* missionCatchUp('catch_up', missionId)
      const followed = new Set(caughtUp.failedRuns.map(failureKey))

      for (const failed of caughtUp.failedRuns) yield* catchUpFailure(missionId, failed)

      for (const question of caughtUp.openQuestions) yield* catchUpQuestion(question)

      const classifyEvent = (event: RecordedEvent) => {
        const name = `classified:${event.sequence}`

        if (event.type === 'release.finished') {
          const finished = Option.getOrUndefined(decodeReleaseFinished(event.data))

          if (finished === undefined || finished.outcome === 'not_released') return Effect.void

          if (finished.outcome !== 'published' || finished.tag === undefined)
            return journalClassification(
              name,
              event.occurredAt,
              ReleaseFailed.make({ runId: finished.runId, published: false })
            )

          const release: ReleaseState = {
            runId: finished.runId,
            tag: finished.tag,
            deploys: new Map((finished.deploys ?? []).map(deploy => [deploy.runId, deploy]))
          }

          const classified = classifyPublished(release)

          if (classified._tag === 'DeployPending') waiting.set(release.runId, release)

          return journalClassification(name, event.occurredAt, classified)
        }

        if (event.type === 'mission.deploy_finished') {
          const finished = Option.getOrUndefined(decodeDeployFinished(event.data))
          const release = finished === undefined ? undefined : waiting.get(finished.runId)

          if (finished === undefined || release === undefined) return Effect.void

          release.deploys.set(finished.deployRunId, {
            runId: finished.deployRunId,
            deployIds: finished.deployIds,
            status: finished.status
          })

          const classified = classifyPublished(release)

          if (classified._tag !== 'DeployPending') waiting.delete(release.runId)

          return journalClassification(name, event.occurredAt, classified)
        }

        return Effect.void
      }

      for (let round = 1; ; round++) {
        const read = yield* nextEvents(`events:${round}`, {
          types: missionEventTypes,
          correlate: { missionId },
          after
        })

        after = read.cursor

        for (const event of read.events) {
          yield* observed(missionId, event)
          yield* classifyEvent(event)

          if (event.type === 'run.failed' && !followed.has(failureKey(event.data)))
            yield* followFailedBuild(missionId, event.data, event.occurredAt)

          if (event.type === 'run.question_asked') yield* passWorkQuestion(event)

          if (event.type === 'mission.gate_ready' || (event.type === 'mission.lead_changed' && gate === 'refused'))
            gate = yield* startReadyGate(`gate:${event.sequence}`, missionId, event.occurredAt)

          if (event.type === 'mission.completed')
            return { missionId, status: 'completed' as const, reason: 'Its Mission completed' }
        }
      }
    })
})
