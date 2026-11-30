import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { PipelineJob, pipelineMoved, PipelineStatus, pipelineStatus, reportPipeline } from './activities'
import { step } from './step'
import { verify } from './steps'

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

/**
 * Waits for the pipeline at a ChangeRequest's newest head. Where the forge runs none and the repository has Runner
 * pipeline checks, it runs them with `verify` and posts them with `reportPipeline`; otherwise it waits for the next
 * pipeline Event at any head and reads again, so a head pushed meanwhile is the one it answers for.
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

        if (looks !== undefined && look > looks) return new Pending({ head, pipeline })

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
        } else yield* pipelineMoved(`moved:${look}`, changeRequestId, pipeline)

        pipeline = yield* pipelineStatus(`pipeline:${look}`, request)
      }
    })
})
