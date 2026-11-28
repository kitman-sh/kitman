import { ApplicationNotFoundError, RunFileStore } from '@kitman/application'
import {
  RunFileList,
  RunFileRemoveRequest,
  maxRunFileTextBytes,
  RunFileText,
  RunFileUrls,
  RunFileUrlsRequest,
  RunFileView
} from '@kitman/core'
import { isWholeNumber, Numeric, standard, standardResponse } from '@kitman/core/schema'
import { toIso } from '@kitman/core/time'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { AuditService } from '../services/audit.service'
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

            return { urls: urls.map(url => ({ id: url.id, url: url.url, expiresAt: toIso(url.expiresAt) })) }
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
