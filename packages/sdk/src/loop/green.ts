import * as DateTime from 'effect/DateTime'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { PipelineJob, pipelineMoved, PipelineStatus, pipelineStatus, reportPipeline } from './activities'
import { step } from './step'
import { ChangeRequestClosed, verify, waitFor } from './steps'

/** The newest head's pipeline passed; `pipeline` is the read that says so. */
export class Green extends Schema.TaggedClass<Green>()('Green', {
  head: Schema.String,
  jobs: Schema.Array(PipelineJob),
  pipeline: PipelineStatus
}) {}

/** The pipeline had no result after the `looks` asked for; `pipeline` is the last read. */
export class Pending extends Schema.TaggedClass<Pending>()('Pending', {
  head: Schema.String,
  pipeline: PipelineStatus
}) {}

export class PipelineFailed extends Schema.TaggedError<PipelineFailed>()('PipelineFailed', {
  head: Schema.String,
  jobs: Schema.Array(PipelineJob),
  target: PipelineStatus.fields.target,
  pipeline: PipelineStatus
}) {}

export class PipelineCanceled extends Schema.TaggedError<PipelineCanceled>()('PipelineCanceled', {
  head: Schema.String,
  pipeline: PipelineStatus
}) {}

/** The repository's pipeline runs on a Runner, and could not run there at `head`. */
export class PipelineNotRun extends Schema.TaggedError<PipelineNotRun>()('PipelineNotRun', {
  head: Schema.String,
  reason: Schema.String
}) {}

/** How long it waits in all for a forge that shows no pipeline at the head, as `pipelineMoved` does for one that runs. */
const noPipelineWait = Duration.hours(6)

/** A push straight to the target makes no Event, so only a read shows the pipeline checks it brought. */
const targetLook = Duration.minutes(30)

const timeOf = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso))

/** A read that shows no pipeline at the head, and no Runner checks to run in its place. */
type SilentRead = PipelineStatus & { readonly readAt: string }

const isSilent = (read: PipelineStatus): read is SilentRead =>
  read.status === 'none' && read.runnerChecks === undefined && read.readAt !== undefined

/** The head no pipeline has shown at, when it was first read so, and how long the waits on it have been. */
type Silence = { readonly head: string; readonly since: string; readonly waited: Duration.Duration }

/**
 * Waits for the pipeline Event a `silent` read lacks, or for a merge into the target, which may bring pipeline checks;
 * `undefined` when it is time to read the target again. It times out once the silence has lasted `noPipelineWait`.
 */
const silenceBroken = (name: string, changeRequestId: string, silent: SilentRead, silence: Silence) =>
  Effect.gen(function* () {
    const { readAt: since, targetBranch, repository } = silent
    const lasted = Duration.max(silence.waited, Duration.millis(timeOf(since) - timeOf(silence.since)))
    const left = Duration.max(Duration.subtract(noPipelineWait, lasted), Duration.seconds(1))
    const timeout = Duration.min(targetLook, left)

    const woke = yield* waitFor(name, {
      event: 'change_request.pipeline',
      filter: { changeRequestId },
      since,
      timeout,
      or: [
        {
          event: 'change_request.closed',
          filter: {
            merged: true,
            ...(targetBranch === undefined ? undefined : { targetBranch }),
            ...(repository === undefined ? undefined : { repository })
          },
          since
        }
      ]
    }).pipe(
      Effect.catchTag('WaitTimedOut', timedOut =>
        Duration.isLessThanOrEqualTo(left, targetLook) ? Effect.fail(timedOut) : Effect.undefined
      )
    )

    if (woke?.type === 'change_request.closed' && woke.payload.changeRequestId === changeRequestId)
      return yield* new ChangeRequestClosed({ step: name, merged: woke.payload.merged === true })

    return {
      pipelineShown: woke?.type === 'change_request.pipeline',
      silence: { ...silence, waited: woke === undefined ? Duration.sum(lasted, timeout) : lasted }
    }
  })

/**
 * Waits for the pipeline at a ChangeRequest's newest head. Where the forge runs none and the repository has Runner
 * pipeline checks, it runs them with `verify` and posts them with `reportPipeline`; otherwise it waits for the next
 * pipeline Event at any head and reads again, so a head pushed meanwhile is the one it answers for. While the forge
 * shows no pipeline, it also reads again when the target moves, and runs the pipeline checks that brought.
 */
export const green = step('green', {
  payload: {
    changeRequestId: Schema.String.annotate({ description: 'The ChangeRequest whose pipeline it waits for' }),
    read: Schema.optionalKey(PipelineStatus).annotate({
      description: 'A `pipelineStatus` read the caller already made, which it starts from instead of reading again'
    }),
    behind: Schema.optionalKey(Schema.Literal(true)).annotate({
      description: 'Reads `behind` too, as `pipelineStatus` does when asked'
    }),
    looks: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
      description:
        'Runner runs or waits it takes before it ends Pending; it waits on until the pipeline ends when left out'
    })
  },
  success: Schema.Union([Green, Pending]),
  error: Schema.Union([PipelineFailed, PipelineCanceled, PipelineNotRun]),
  run: ({ changeRequestId, read, behind, looks }) =>
    Effect.gen(function* () {
      const request = { changeRequestId, ...(behind === undefined ? undefined : { behind }) }
      let pipeline = read ?? (yield* pipelineStatus('pipeline', request))
      const ranAt = new Set<string>()
      let taken = 0
      let silence: Silence | undefined

      for (let look = 1; ; look++) {
        const { head, jobs } = pipeline

        if (pipeline.status === 'success') return new Green({ head, jobs, pipeline })

        if (pipeline.status === 'failed')
          return yield* new PipelineFailed({
            head,
            jobs,
            ...(pipeline.target === undefined ? undefined : { target: pipeline.target }),
            pipeline
          })

        if (pipeline.status === 'canceled') return yield* new PipelineCanceled({ head, pipeline })

        if (looks !== undefined && taken >= looks) return new Pending({ head, pipeline })

        const checks = pipeline.runnerChecks

        if (pipeline.status === 'none' && checks !== undefined && ranAt.has(head))
          return yield* new PipelineNotRun({ head, reason: 'no result was recorded after it ran' })

        if (pipeline.status === 'none' && checks !== undefined) {
          ranAt.add(head)
          const verification = `runner:${look}`

          yield* verify(verification, { revision: head, checks }).pipe(
            Effect.catchTag('StepFailed', error => Effect.fail(new PipelineNotRun({ head, reason: error.reason })))
          )
          yield* reportPipeline(`report:${look}`, { changeRequestId, verification })
        } else if (isSilent(pipeline)) {
          const broken = yield* silenceBroken(
            `moved:${look}`,
            changeRequestId,
            pipeline,
            silence?.head === head ? silence : { head, since: pipeline.readAt, waited: Duration.zero }
          )

          silence = broken.pipelineShown ? undefined : broken.silence
        } else yield* pipelineMoved(`moved:${look}`, changeRequestId, pipeline)

        pipeline = yield* pipelineStatus(`pipeline:${look}`, request)

        // Only the target moved, and brought no pipeline checks, so the look goes on.
        if (silence !== undefined && isSilent(pipeline) && pipeline.head === silence.head) continue
        silence = undefined
        taken++
      }
    })
})
