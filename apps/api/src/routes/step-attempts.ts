import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import {
  Question,
  RunFilePartUrl,
  RunFileRecord,
  RunFileSlotted,
  StepBrief,
  StepCheckOutput,
  StepFailedChecks,
  StepOutputSubmission,
  StepOutputSubmissionResult,
  StepRunFileRequest,
  StepSessionUpdate,
  UploadedRunFilePart
} from '@kitman/core'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { ForbiddenError, HttpError, InternalError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { isRefused, presigned, runFileRecord, uploadRecord } from '../services/run-file-records'
import { RunnerService } from '../services/runner.service'
import { createPublicRouteContextParser, routeContextCandidates } from './route-context'

export const StepCredentialHeader = 'x-kitman-step-credential'

type StepAttemptRouteContext = {
  readonly run: RunEffect<RunnerService>
}

const parseStepAttemptRouteContext = createPublicRouteContextParser<StepAttemptRouteContext>()

const OptionValue = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

const requiredCredential = (headers: Headers) => {
  const credential = headers.get(StepCredentialHeader)

  return credential === null || credential.length === 0
    ? Effect.fail(new ForbiddenError('A StepAttempt credential is required'))
    : Effect.succeed(credential)
}

const service = Effect.gen(function* () {
  const runner = yield* RunnerService

  if (
    runner.stepBrief === undefined ||
    runner.submitStepOutput === undefined ||
    runner.recordStepSessionUpdate === undefined ||
    runner.askFromStep === undefined ||
    runner.stepQuestion === undefined ||
    runner.stepRunFiles === undefined ||
    runner.stepFailedChecks === undefined ||
    runner.stepCheckOutput === undefined
  )
    return yield* new InternalError({ message: 'StepAttempt tools are not available' })

  return {
    stepBrief: runner.stepBrief,
    submitStepOutput: runner.submitStepOutput,
    recordStepSessionUpdate: runner.recordStepSessionUpdate,
    askFromStep: runner.askFromStep,
    stepQuestion: runner.stepQuestion,
    stepRunFiles: runner.stepRunFiles,
    stepFailedChecks: runner.stepFailedChecks,
    stepCheckOutput: runner.stepCheckOutput
  }
})

const FileParams = standard(Schema.Struct({ stepAttemptId: Schema.String, fileId: Schema.String }))

/** The agent's StepAttempt-scoped Kitman MCP tools, authorized by the credential its Runner was given. */
export const StepAttemptRoutes = new Elysia({ prefix: '/step-attempts/:stepAttemptId', tags: ['Step attempts'] })
  .get(
    '/brief',
    ({ params, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          return yield* (yield* service).stepBrief(params.stepAttemptId, credential)
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String })),
      response: { 200: standardResponse(StepBrief) }
    }
  )
  .post(
    '/output',
    ({ params, body, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          return yield* (yield* service).submitStepOutput(params.stepAttemptId, credential, body.output)
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String })),
      body: standard(StepOutputSubmission),
      response: { 200: standardResponse(StepOutputSubmissionResult) }
    }
  )
  .post(
    '/session-updates',
    ({ params, body, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)
          yield* (yield* service).recordStepSessionUpdate(params.stepAttemptId, credential, body)

          return { recorded: true }
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String })),
      body: standard(StepSessionUpdate),
      response: { 200: standardResponse(Schema.Struct({ recorded: Schema.Boolean })) }
    }
  )
  .post(
    '/questions',
    ({ params, body, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          return yield* (yield* service).askFromStep(params.stepAttemptId, credential, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String })),
      body: standard(
        Schema.Struct({
          prompt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000)),
          /** An option is its answer, or its answer with a short trade-off beside it. */
          options: Schema.optionalKey(
            Schema.Array(
              Schema.Union([
                OptionValue,
                Schema.Struct({
                  value: OptionValue,
                  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(400)))
                })
              ])
            ).check(Schema.isMinLength(2), Schema.isMaxLength(10))
          ),
          recommended: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
          recommendationReason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_000))),
          informationOnly: Schema.optionalKey(Schema.Boolean),
          /** Only a person may answer it. */
          humanOnly: Schema.optionalKey(Schema.Boolean),
          /** Unbounded here: a criterion is as long as the Task's, and the service measures a title itself. */
          split: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({ title: Schema.String, promise: Schema.String, criteria: Schema.Array(Schema.String) })
            )
          )
        })
      ),
      response: { 200: standardResponse(Question) }
    }
  )
  .get(
    '/questions/:questionId',
    ({ params, query, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          return yield* (yield* service).stepQuestion(
            params.stepAttemptId,
            credential,
            params.questionId,
            query.waitSeconds === undefined ? undefined : Duration.seconds(query.waitSeconds)
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String, questionId: Schema.String })),
      // An open Question is answered when it closes, or after this long: under Bun's 10 s idle timeout.
      query: standard(
        Schema.Struct({
          waitSeconds: Schema.optionalKey(
            Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 8 }))
          )
        })
      ),
      response: { 200: standardResponse(Question) }
    }
  )
  .get(
    '/checks',
    ({ params, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          return { checks: yield* (yield* service).stepFailedChecks(params.stepAttemptId, credential) }
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String })),
      response: { 200: standardResponse(StepFailedChecks) }
    }
  )
  .get(
    '/checks/:evidenceId/output',
    ({ params, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          return yield* (yield* service).stepCheckOutput(params.stepAttemptId, credential, params.evidenceId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String, evidenceId: Schema.String })),
      response: { 200: standardResponse(StepCheckOutput) }
    }
  )
  .post(
    '/files',
    ({ params, body, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)
          const { store, scope, step } = yield* (yield* service).stepRunFiles(params.stepAttemptId, credential)

          const slotted = yield* store
            .slot(scope, { ...body, step, stepAttemptId: params.stepAttemptId, madeBy: 'agent' })
            .pipe(
              Effect.catchIf(isRefused, refused =>
                Effect.fail(new HttpError(422, `run_file_${refused.reason}`, refused.message))
              )
            )

          return {
            file: runFileRecord(slotted.file),
            ...(slotted.upload === undefined ? undefined : { upload: uploadRecord(slotted.upload) })
          }
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String })),
      body: standard(StepRunFileRequest),
      response: { 200: standardResponse(RunFileSlotted) }
    }
  )
  .post(
    '/files/:fileId/parts',
    ({ params, body, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)
          const { store, scope } = yield* (yield* service).stepRunFiles(params.stepAttemptId, credential)
          const parts = yield* store.parts(scope, { fileId: params.fileId, partNumbers: body.partNumbers })

          return { parts: parts.map(part => ({ partNumber: part.partNumber, ...presigned(part) })) }
        })
      )
    },
    {
      params: FileParams,
      body: standard(
        Schema.Struct({ partNumbers: Schema.Array(Schema.Int).check(Schema.isMinLength(1), Schema.isMaxLength(100)) })
      ),
      response: { 200: standardResponse(Schema.Struct({ parts: Schema.Array(RunFilePartUrl) })) }
    }
  )
  .post(
    '/files/:fileId/complete',
    ({ params, body, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)
          const { store, scope } = yield* (yield* service).stepRunFiles(params.stepAttemptId, credential)

          return runFileRecord(
            yield* store.complete(scope, {
              fileId: params.fileId,
              ...(body.parts === undefined ? undefined : { parts: body.parts })
            })
          )
        })
      )
    },
    {
      params: FileParams,
      body: standard(Schema.Struct({ parts: Schema.optionalKey(Schema.Array(UploadedRunFilePart)) })),
      response: { 200: standardResponse(RunFileRecord) }
    }
  )
