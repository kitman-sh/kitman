import { ApplicationNotFoundError, attachment, isSearchRefusal, RunFileStore } from '@kitman/application'
import {
  CheckTestFailuresResult,
  RunFileList,
  RunFileRemoveRequest,
  RunFileSearchModes,
  RunFileSearchResult,
  maxRunFileTextBytes,
  RunFileText,
  RunFileUrls,
  RunFileUrlsRequest,
  RunFileView,
  Timestamp
} from '@kitman/core'
import { isWholeNumber, Numeric, standard, standardResponse } from '@kitman/core/schema'
import { toIso } from '@kitman/core/time'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { AuditService } from '../services/audit.service'
import { searchAudit, testFailuresAudit } from '../services/run-file-records'
import { ForgeContentAccess } from '../services/forge-content-access.service'
import { RunService } from '../services/run.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type RunFileRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<RunService | WorkspaceAccessService | ForgeContentAccess | RunFileStore | AuditService>
}

const parseRunFileRouteContext = createAuthenticatedRouteContextParser<RunFileRouteContext>()

const notFound = () => new NotFoundError('Not found')

const isHidden = (cause: Cause.Cause<Error>) => {
  const error = Cause.squash(cause)

  return error instanceof ForbiddenError || error instanceof NotFoundError || error instanceof ApplicationNotFoundError
}

/** Every refusal answers as one 404, so a reader learns nothing of a Run or file they can't see. */
const hidden = <A, R>(effect: Effect.Effect<A, Error, R>) =>
  Effect.catchCauseIf(effect, isHidden, () => Effect.fail(notFound()))

const visibleRun = (actor: ActorContext, runId: string) =>
  Effect.gen(function* () {
    const found = yield* (yield* RunService).get(runId)
    yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, found.workspaceId)

    return found
  })

const contentReadable = (actor: ActorContext, run: { readonly workspaceId: string; readonly teamId?: string }) =>
  Effect.flatMap(ForgeContentAccess, access =>
    access.readable(actor, {
      workspaceId: run.workspaceId,
      ...(run.teamId === undefined ? undefined : { teamId: run.teamId })
    })
  )

const RunParams = standard(Schema.Struct({ runId: Schema.String }))

const WorkspaceParams = standard(Schema.Struct({ workspaceId: Schema.String }))

const RunFileSearchQueryParams = Schema.Struct({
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

const CheckTestFailuresQueryParams = Schema.Struct({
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

const invalidSearchError = (cause: Cause.Cause<Error>) => {
  const error = Cause.squash(cause)

  return error instanceof Error && isSearchRefusal(error)
}

export const RunFileRoutes = new Elysia({ tags: ['Run Files'] })
  .get(
    '/runs/:runId/files',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunFileRouteContext(actorCandidate, runCandidate)

      return run(
        hidden(
          Effect.gen(function* () {
            const found = yield* visibleRun(actor, params.runId)
            const files = yield* RunFileStore
            const scope = { workspaceId: found.workspaceId, runId: found.id }

            if (!(yield* contentReadable(actor, found))) return { count: yield* files.count(scope, query) }

            return { files: yield* files.list(scope, query) }
          })
        )
      )
    },
    {
      params: RunParams,
      query: standard(Schema.Struct({ step: Schema.optionalKey(Schema.String) })),
      response: { 200: standardResponse(RunFileList) }
    }
  )
  .post(
    '/runs/:runId/files/urls',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunFileRouteContext(actorCandidate, runCandidate)

      return run(
        hidden(
          Effect.gen(function* () {
            const found = yield* visibleRun(actor, params.runId)

            if (!(yield* contentReadable(actor, found))) return yield* notFound()

            const urls = yield* (yield* RunFileStore).urls(
              { workspaceId: found.workspaceId, runId: found.id },
              body.ids
            )

            yield* (yield* AuditService).record({
              actor,
              workspaceId: found.workspaceId,
              action: 'run_file_urls_issued',
              entityType: 'run',
              entityId: found.id,
              metadata: { fileIds: urls.map(url => url.id), use: body.use }
            })

            return {
              urls: urls.map(url => ({
                id: url.id,
                url: url.url,
                expiresAt: toIso(url.expiresAt),
                ...(url.encoding === undefined ? undefined : { encoding: url.encoding })
              }))
            }
          })
        )
      )
    },
    { params: RunParams, body: standard(RunFileUrlsRequest), response: { 200: standardResponse(RunFileUrls) } }
  )
  .get(
    '/runs/:runId/files/:fileId/text',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunFileRouteContext(actorCandidate, runCandidate)

      return run(
        hidden(
          Effect.gen(function* () {
            const found = yield* visibleRun(actor, params.runId)

            if (!(yield* contentReadable(actor, found))) return yield* notFound()

            const read = yield* (yield* RunFileStore).readText(
              { workspaceId: found.workspaceId, runId: found.id },
              { fileId: params.fileId, ...query }
            )

            yield* (yield* AuditService).record({
              actor,
              workspaceId: found.workspaceId,
              action: 'run_file_read',
              entityType: 'run',
              entityId: found.id,
              metadata: { fileId: read.file.id, offset: read.offset, end: read.end }
            })

            return read
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String, fileId: Schema.String })),
      query: standard(
        Schema.Struct({
          offset: Schema.optionalKey(Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(0))),
          length: Schema.optionalKey(
            Numeric.check(isWholeNumber, Schema.isBetween({ minimum: 1, maximum: maxRunFileTextBytes }))
          )
        })
      ),
      response: { 200: standardResponse(RunFileText) }
    }
  )
  .get(
    '/runs/:runId/files/:fileId/content',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunFileRouteContext(actorCandidate, runCandidate)

      return run(
        hidden(
          Effect.gen(function* () {
            const found = yield* visibleRun(actor, params.runId)

            if (!(yield* contentReadable(actor, found))) return yield* notFound()

            const { file, stream } = yield* (yield* RunFileStore).readContentStream(
              { workspaceId: found.workspaceId, runId: found.id },
              { fileId: params.fileId }
            )

            yield* (yield* AuditService).record({
              actor,
              workspaceId: found.workspaceId,
              action: 'run_file_read',
              entityType: 'run',
              entityId: found.id,
              metadata: { fileId: file.id, download: true }
            })

            const body = Stream.toReadableStream(stream)

            return new Response(body, {
              headers: {
                'content-type': file.contentType,
                'content-disposition': attachment(file.name),
                'x-content-type-options': 'nosniff',
                'cache-control': 'private, no-store'
              }
            })
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String, fileId: Schema.String })),
      detail: {
        description:
          'Streams an available Run File as an attachment, transparently decompressing files stored compressed at rest.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/run-files/search',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunFileRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)
          const access = yield* ForgeContentAccess

          const found = yield* (yield* RunFileStore).search({
            workspaceId: params.workspaceId,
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
            readable: scope => access.readable(actor, { workspaceId: params.workspaceId, ...scope })
          })

          yield* (yield* AuditService).record({
            actor,
            workspaceId: params.workspaceId,
            ...searchAudit(params.workspaceId, found)
          })

          return found
        }).pipe(
          Effect.catchCauseIf(invalidSearchError, cause => {
            const error = Cause.squash(cause)

            return Effect.fail(new BadRequestError(error instanceof Error ? error.message : String(error)))
          })
        )
      )
    },
    {
      params: WorkspaceParams,
      query: standard(RunFileSearchQueryParams),
      response: { 200: standardResponse(RunFileSearchResult) },
      detail: {
        description:
          'Searches available text Run Files across Runs in the Workspace by text or regex, filtered by Task, Run, Loop, check name, status and time.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/checks/test-failures',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunFileRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          yield* (yield* WorkspaceAccessService).requireWorkspaceMember(actor, params.workspaceId)
          const access = yield* ForgeContentAccess

          const { result, filesRead } = yield* (yield* RunFileStore).testFailures({
            workspaceId: params.workspaceId,
            ...(query.task === undefined ? undefined : { task: query.task }),
            ...(query.runId === undefined ? undefined : { runId: query.runId }),
            ...(query.loop === undefined ? undefined : { loop: query.loop }),
            ...(query.check === undefined ? undefined : { check: query.check }),
            ...(query.repoBindingId === undefined ? undefined : { repoBindingId: query.repoBindingId }),
            ...(query.test === undefined ? undefined : { test: query.test }),
            ...(query.since === undefined ? undefined : { since: query.since }),
            ...(query.until === undefined ? undefined : { until: query.until }),
            ...(query.limit === undefined ? undefined : { limit: query.limit }),
            readable: scope => access.readable(actor, { workspaceId: params.workspaceId, ...scope })
          })

          if (filesRead.length > 0)
            yield* (yield* AuditService).record({
              actor,
              workspaceId: params.workspaceId,
              ...testFailuresAudit(params.workspaceId, filesRead)
            })

          return result
        })
      )
    },
    {
      params: WorkspaceParams,
      query: standard(CheckTestFailuresQueryParams),
      response: { 200: standardResponse(CheckTestFailuresResult) },
      detail: {
        description:
          'Aggregates failed tests across Runs from JUnit reports and check output so retrospectives can see which tests failed, how often and since when.'
      }
    }
  )
  .delete(
    '/runs/:runId/files/:fileId',
    ({ params, body, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseRunFileRouteContext(actorCandidate, runCandidate)

      return run(
        hidden(
          Effect.gen(function* () {
            const found = yield* visibleRun(actor, params.runId)

            if (!(yield* contentReadable(actor, found))) return yield* notFound()

            const removed = yield* (yield* RunFileStore).remove(
              { workspaceId: found.workspaceId, runId: found.id },
              {
                fileId: params.fileId,
                by: actor.actorType === 'human' ? actor.userId : actor.actorId,
                ...(body.note === undefined ? undefined : { note: body.note })
              }
            )

            yield* (yield* AuditService).record({
              actor,
              workspaceId: found.workspaceId,
              action: 'run_file_removed',
              entityType: 'run',
              entityId: found.id,
              metadata: { fileId: removed.id }
            })

            return removed
          })
        )
      )
    },
    {
      params: standard(Schema.Struct({ runId: Schema.String, fileId: Schema.String })),
      body: standard(RunFileRemoveRequest),
      response: { 200: standardResponse(RunFileView) }
    }
  )
