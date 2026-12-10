import { action, defineLoop, nextEvents, pmRunOf, type RecordedEvent, retryRun } from '@kitman-sh/sdk/loop'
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
  'run.failed'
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
const followFailedBuild = (missionId: string, event: RecordedEvent) =>
  Effect.gen(function* () {
    const data = event.data
    const runId = text(data.runId)
    const taskId = text(data.taskId)

    if (text(data.loop) !== buildLoop || runId === undefined) return

    const attempt = integer(data.attempt) ?? 1
    const errorClass = text(data.errorClass) ?? 'unknown'
    const where = text(data.step) ?? text(data.stepKind) ?? 'the Run'
    const retriedBy = text(data.retriedByRunId)
    const at = event.occurredAt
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

      for (let round = 1; ; round++) {
        const read = yield* nextEvents(`events:${round}`, {
          types: missionEventTypes,
          correlate: { missionId },
          after
        })

        after = read.cursor

        for (const event of read.events) {
          yield* observed(missionId, event)

          if (event.type === 'run.failed') yield* followFailedBuild(missionId, event)

          if (event.type === 'mission.completed')
            return { missionId, status: 'completed' as const, reason: 'Its Mission completed' }
        }
      }
    })
})
