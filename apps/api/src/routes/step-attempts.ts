import { isSearchRefusal } from '@kitman/application'
import * as Cause from 'effect/Cause'
import * as Schema from 'effect/Schema'
import { isWholeNumber, Numeric, standard, standardResponse } from '@kitman/core/schema'
import {
  AskerReplyCreate,
  CheckTestFailuresResult,
  NetworkHostRequest,
  NetworkHostRequested,
  networkHostRefused,
  Question,
  QuestionMessage,
  RunFilePartUrl,
  RunFileRecord,
  RunFileSearchModes,
  RunFileSearchResult,
  RunFileSlotted,
  StepBrief,
  StepCheckOutput,
  StepDecisionAsk,
  StepFailedChecks,
  StepOutputSubmission,
  StepOutputSubmissionResult,
  StepRunFile,
  StepRunFileRequest,
  StepSessionUpdate,
  Timestamp,
  UploadedRunFilePart,
  VisionRecordPage,
  VisionRecordQuery
} from '@kitman/core'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { BadRequestError, ForbiddenError, HttpError, InternalError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { AuditService } from '../services/audit.service'
import {
  isRefused,
  presigned,
  runFileRecord,
  searchAudit,
  testFailuresAudit,
  uploadRecord
} from '../services/run-file-records'
import { RunnerService } from '../services/runner.service'
import { createPublicRouteContextParser, routeContextCandidates } from './route-context'

export const StepCredentialHeader = 'x-kitman-step-credential'

type StepAttemptRouteContext = {
  readonly run: RunEffect<RunnerService | AuditService>
}

/** The agent of a StepAttempt, which reads with its step credential rather than as an actor. */
const stepAgent = (stepAttemptId: string) => ({ actorType: 'agent' as const, actorId: `step_attempt:${stepAttemptId}` })

const parseStepAttemptRouteContext = createPublicRouteContextParser<StepAttemptRouteContext>()

const OptionValue = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

/** An agent's ask in the old shape, which ask-cutover deletes. */
const LegacyStepAsk = Schema.Struct({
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
  /** The person may answer in words beside the options. */
  freeText: Schema.optionalKey(Schema.Boolean),
  recommended: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4_000))),
  recommendationReason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_000))),
  informationOnly: Schema.optionalKey(Schema.Boolean),
  /** Only a person may answer it. */
  humanOnly: Schema.optionalKey(Schema.Boolean),
  /** Unbounded here: a criterion is as long as the Task's, and the service measures a title itself. */
  split: Schema.optionalKey(
    Schema.Array(Schema.Struct({ title: Schema.String, promise: Schema.String, criteria: Schema.Array(Schema.String) }))
  )
})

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
    runner.requestNetworkHostFromStep === undefined ||
    runner.stepQuestion === undefined ||
    runner.askerReply === undefined ||
    runner.stepRunFiles === undefined ||
    runner.stepFailedChecks === undefined ||
    runner.stepCheckOutput === undefined ||
    runner.stepRunFile === undefined ||
    runner.stepVisionRecord === undefined
  )
    return yield* new InternalError({ message: 'StepAttempt tools are not available' })

  return {
    stepBrief: runner.stepBrief,
    submitStepOutput: runner.submitStepOutput,
    recordStepSessionUpdate: runner.recordStepSessionUpdate,
    askFromStep: runner.askFromStep,
    requestNetworkHostFromStep: runner.requestNetworkHostFromStep,
    stepQuestion: runner.stepQuestion,
    ...(runner.withdrawStepQuestion === undefined ? undefined : { withdrawStepQuestion: runner.withdrawStepQuestion }),
    askerReply: runner.askerReply,
    stepRunFiles: runner.stepRunFiles,
    stepFailedChecks: runner.stepFailedChecks,
    stepCheckOutput: runner.stepCheckOutput,
    stepRunFile: runner.stepRunFile,
    stepVisionRecord: runner.stepVisionRecord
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
      body: standard(Schema.Union([StepDecisionAsk, LegacyStepAsk])),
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
  .post(
    '/questions/:questionId/withdraw',
    ({ params, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)
          const withdraw = (yield* service).withdrawStepQuestion

          if (withdraw === undefined) return yield* new InternalError({ message: 'Questions are not available' })

          return yield* withdraw(params.stepAttemptId, credential, params.questionId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String, questionId: Schema.String })),
      response: { 200: standardResponse(Question) }
    }
  )
  .post(
    '/questions/:questionId/replies',
    ({ params, body, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          return yield* (yield* service).askerReply(params.stepAttemptId, credential, params.questionId, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String, questionId: Schema.String })),
      body: standard(AskerReplyCreate),
      response: { 200: standardResponse(QuestionMessage) }
    }
  )
  .post(
    '/network-hosts',
    ({ params, body, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          return yield* (yield* service).requestNetworkHostFromStep(params.stepAttemptId, credential, body)
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String })),
      body: standard(NetworkHostRequest, {
        refused: `${networkHostRefused}. Give a \`reason\` too, of at most 1000 characters`
      }),
      response: { 200: standardResponse(NetworkHostRequested) }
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

          const { store, scope, step } = yield* (yield* service).stepRunFiles(params.stepAttemptId, credential, {
            write: true
          })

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
  .get(
    '/files/:fileId',
    ({ params, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          return yield* (yield* service).stepRunFile(params.stepAttemptId, credential, params.fileId)
        })
      )
    },
    {
      params: FileParams,
      response: { 200: standardResponse(StepRunFile) }
    }
  )
  .post(
    '/files/:fileId/parts',
    ({ params, body, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          const { store, scope } = yield* (yield* service).stepRunFiles(params.stepAttemptId, credential, {
            write: true
          })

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

          const { store, scope } = yield* (yield* service).stepRunFiles(params.stepAttemptId, credential, {
            write: true
          })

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
  .get(
    '/run-files/search',
    ({ params, query, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)
          const { store, scope, teamId } = yield* (yield* service).stepRunFiles(params.stepAttemptId, credential)
          yield* store.requireLive(scope)
          const allowedTeam = teamId ?? null

          const found = yield* store.search({
            workspaceId: scope.workspaceId,
            q: query.q,
            ...(query.mode === undefined ? undefined : { mode: query.mode }),
            ...(query.caseSensitive === undefined ? undefined : { caseSensitive: query.caseSensitive === 'true' }),
            ...(query.task === undefined ? undefined : { task: query.task }),
            ...(query.runId === undefined ? undefined : { runId: query.runId }),
            ...(query.loop === undefined ? undefined : { loop: query.loop }),
            ...(query.check === undefined ? undefined : { check: query.check }),
            ...(query.status === undefined ? undefined : { status: query.status }),
            ...(query.since === undefined ? undefined : { since: query.since }),
            ...(query.until === undefined ? undefined : { until: query.until }),
            ...(query.name === undefined ? undefined : { name: query.name }),
            ...(query.limit === undefined ? undefined : { limit: query.limit }),
            ...(query.cursor === undefined ? undefined : { cursor: query.cursor }),
            readable: target => Effect.succeed(target.teamId === undefined || target.teamId === allowedTeam)
          })

          yield* (yield* AuditService).record({
            actor: stepAgent(params.stepAttemptId),
            workspaceId: scope.workspaceId,
            ...searchAudit(scope.workspaceId, found)
          })

          return found
        }).pipe(
          Effect.catchCauseIf(
            cause => {
              const error = Cause.squash(cause)

              return error instanceof Error && isSearchRefusal(error)
            },
            cause => {
              const error = Cause.squash(cause)

              return Effect.fail(new BadRequestError(error instanceof Error ? error.message : String(error)))
            }
          )
        )
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String })),
      query: standard(
        Schema.Struct({
          q: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
          mode: Schema.optionalKey(Schema.Literals(RunFileSearchModes)),
          caseSensitive: Schema.optionalKey(Schema.Literals(['true', 'false'])),
          task: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
          runId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
          loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
          check: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
          status: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
          since: Schema.optionalKey(Timestamp),
          until: Schema.optionalKey(Timestamp),
          name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))),
          limit: Schema.optionalKey(Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1))),
          cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
        })
      ),
      response: { 200: standardResponse(RunFileSearchResult) }
    }
  )
  .get(
    '/test-failures',
    ({ params, query, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)
          const { store, scope, teamId } = yield* (yield* service).stepRunFiles(params.stepAttemptId, credential)
          yield* store.requireLive(scope)
          const allowedTeam = teamId ?? null

          const { result, filesRead } = yield* store.testFailures({
            workspaceId: scope.workspaceId,
            ...(query.task === undefined ? undefined : { task: query.task }),
            ...(query.runId === undefined ? undefined : { runId: query.runId }),
            ...(query.loop === undefined ? undefined : { loop: query.loop }),
            ...(query.check === undefined ? undefined : { check: query.check }),
            ...(query.repoBindingId === undefined ? undefined : { repoBindingId: query.repoBindingId }),
            ...(query.test === undefined ? undefined : { test: query.test }),
            ...(query.since === undefined ? undefined : { since: query.since }),
            ...(query.until === undefined ? undefined : { until: query.until }),
            ...(query.limit === undefined ? undefined : { limit: query.limit }),
            readable: target => Effect.succeed(target.teamId === undefined || target.teamId === allowedTeam)
          })

          if (filesRead.length > 0)
            yield* (yield* AuditService).record({
              actor: stepAgent(params.stepAttemptId),
              workspaceId: scope.workspaceId,
              ...testFailuresAudit(scope.workspaceId, filesRead)
            })

          return result
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String })),
      query: standard(
        Schema.Struct({
          task: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
          runId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
          loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
          check: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
          repoBindingId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
          test: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
          since: Schema.optionalKey(Timestamp),
          until: Schema.optionalKey(Timestamp),
          limit: Schema.optionalKey(Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1)))
        })
      ),
      response: { 200: standardResponse(CheckTestFailuresResult) }
    }
  )
  .get(
    '/vision-record',
    ({ params, query, request, ...context }) => {
      const { run } = parseStepAttemptRouteContext(routeContextCandidates(context).run)

      return run(
        Effect.gen(function* () {
          const credential = yield* requiredCredential(request.headers)

          return yield* (yield* service).stepVisionRecord(params.stepAttemptId, credential, query)
        })
      )
    },
    {
      params: standard(Schema.Struct({ stepAttemptId: Schema.String })),
      query: standard(VisionRecordQuery),
      response: { 200: standardResponse(VisionRecordPage) }
    }
  )
