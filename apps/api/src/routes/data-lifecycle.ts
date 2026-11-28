import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { Numeric, standard, standardResponse, isWholeNumber } from '@kitman/core/schema'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'
import {
  DataLifecycleCase,
  DataLifecycleErasure,
  DataLifecycleExportManifest,
  DataLifecycleExportRequest,
  DataLifecycleHold,
  DataLifecycleHoldRequest,
  DataLifecycleRequest,
  DataLifecycleResidueRequest,
  DataLifecycleState,
  DataLifecycleTombstone,
  type DataLifecycleState as DataLifecycleStateValue
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { BadRequestError } from '../http-error'
import { DataLifecycleService } from '../services/data-lifecycle.service'

const IdempotencyHeaders = Schema.Struct({
  'idempotency-key': Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

const MutationHeaders = Schema.Struct({
  ...IdempotencyHeaders.fields,
  ...Schema.Struct({ 'if-match': Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)) }).fields
})

const TransitionBody = Schema.Struct({
  toState: DataLifecycleState,
  reasonClass: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  metadata: Schema.optionalKey(Schema.JsonObject)
})

const ActionBody = Schema.Struct({
  reasonClass: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  metadata: Schema.optionalKey(Schema.JsonObject)
})

const LifecycleCaseList = Schema.Struct({
  items: Schema.Array(DataLifecycleCase),
  nextCursor: Schema.optionalKey(Schema.String)
})

const ListQuery = Schema.Struct({
  limit: Schema.optionalKey(
    Numeric.check(isWholeNumber).check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))
  ),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

const EraseBody = Schema.Struct({
  reasonClass: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  retentionPolicyDigest: Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))),
  holdSummary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))
})

const ExportResponse = Schema.Struct({ case: DataLifecycleCase, manifest: DataLifecycleExportManifest })

const ErasureResponse = Schema.Struct({
  case: DataLifecycleCase,
  erasure: DataLifecycleErasure,
  tombstone: Schema.optionalKey(Schema.String)
})

type DataLifecycleRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<DataLifecycleService>
}

const parseDataLifecycleRouteContext = createAuthenticatedRouteContextParser<DataLifecycleRouteContext>()

function header(headers: Headers, name: string) {
  const value = headers.get(name)

  if (value === null || value.trim().length === 0) throw new BadRequestError(`${name} is required`)

  return value
}

function expectedVersion(headers: Headers) {
  const value = header(headers, 'if-match')
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(value.trim())

  if (!match) throw new BadRequestError('If-Match must contain a resource version')

  return Number(match[1])
}

function actionState(action: 'reject' | 'drain' | 'cancel' | 'resume'): DataLifecycleStateValue {
  if (action === 'reject') return 'rejected'

  if (action === 'drain') return 'draining'

  if (action === 'cancel') return 'canceled'

  return 'draining'
}

export const DataLifecycleRoutes = new Elysia({ tags: ['Data lifecycle'] })
  .post(
    '/lifecycle/offboarding',
    ({ body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)
      const idempotencyKey = header(request.headers, 'idempotency-key')

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.request(actor, { ...body, idempotencyKey })
        })
      )
    },
    {
      body: standard(DataLifecycleRequest),
      headers: standard(IdempotencyHeaders),
      response: { 200: standardResponse(DataLifecycleCase) }
    }
  )
  .get(
    '/lifecycle/offboarding/:caseId',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.get(actor, params.caseId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ caseId: Schema.String })),
      response: { 200: standardResponse(DataLifecycleCase) }
    }
  )
  .get(
    '/lifecycle/offboarding/:caseId/tombstone',
    ({ params, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.getTombstone(actor, params.caseId)
        })
      )
    },
    {
      params: standard(Schema.Struct({ caseId: Schema.String })),
      response: { 200: standardResponse(DataLifecycleTombstone) }
    }
  )
  .get(
    '/workspaces/:workspaceId/lifecycle-cases',
    ({ params, query, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.list(actor, params.workspaceId, query)
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(ListQuery),
      response: { 200: standardResponse(LifecycleCaseList) }
    }
  )
  .post(
    '/lifecycle/offboarding/:caseId/holds',
    ({ params, body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)
      const idempotencyKey = header(request.headers, 'idempotency-key')
      const expectedResourceVersion = expectedVersion(request.headers)

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.openHold(actor, {
            ...body,
            caseId: params.caseId,
            expectedResourceVersion,
            idempotencyKey
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ caseId: Schema.String })),
      headers: standard(MutationHeaders),
      body: standard(DataLifecycleHoldRequest),
      response: { 200: standardResponse(DataLifecycleHold) }
    }
  )
  .post(
    '/lifecycle/offboarding/:caseId/holds/:holdId/release',
    ({ params, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)
      const idempotencyKey = header(request.headers, 'idempotency-key')
      const expectedResourceVersion = expectedVersion(request.headers)

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.releaseHold(actor, {
            caseId: params.caseId,
            holdId: params.holdId,
            expectedResourceVersion,
            idempotencyKey
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ caseId: Schema.String, holdId: Schema.String })),
      headers: standard(MutationHeaders),
      response: { 200: standardResponse(DataLifecycleCase) }
    }
  )
  .post(
    '/lifecycle/offboarding/:caseId/export',
    ({ params, body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)
      const idempotencyKey = header(request.headers, 'idempotency-key')

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.createExport(actor, {
            ...body,
            caseId: params.caseId,
            expectedResourceVersion: expectedVersion(request.headers),
            idempotencyKey
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ caseId: Schema.String })),
      headers: standard(MutationHeaders),
      body: standard(DataLifecycleExportRequest),
      response: { 200: standardResponse(ExportResponse) }
    }
  )
  .post(
    '/lifecycle/offboarding/:caseId/erase',
    ({ params, body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)
      const idempotencyKey = header(request.headers, 'idempotency-key')

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.erase(actor, {
            ...body,
            caseId: params.caseId,
            expectedResourceVersion: expectedVersion(request.headers),
            idempotencyKey
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ caseId: Schema.String })),
      headers: standard(MutationHeaders),
      body: standard(EraseBody),
      response: { 200: standardResponse(ErasureResponse) }
    }
  )
  .post(
    '/lifecycle/offboarding/:caseId/residue',
    ({ params, body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)
      const idempotencyKey = header(request.headers, 'idempotency-key')

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.recordResidue(actor, {
            ...body,
            caseId: params.caseId,
            expectedResourceVersion: expectedVersion(request.headers),
            idempotencyKey
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ caseId: Schema.String })),
      headers: standard(MutationHeaders),
      body: standard(DataLifecycleResidueRequest),
      response: { 200: standardResponse(DataLifecycleCase) }
    }
  )
  .post(
    '/lifecycle/offboarding/:caseId/transition',
    ({ params, body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)
      const idempotencyKey = header(request.headers, 'idempotency-key')
      const expectedResourceVersion = expectedVersion(request.headers)

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.transition(actor, {
            caseId: params.caseId,
            toState: body.toState,
            reasonClass: body.reasonClass,
            ...(body.metadata === undefined ? undefined : { metadata: body.metadata }),
            expectedResourceVersion,
            idempotencyKey
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ caseId: Schema.String })),
      headers: standard(MutationHeaders),
      body: standard(TransitionBody),
      response: { 200: standardResponse(DataLifecycleCase) }
    }
  )

function actionRoute(action: 'reject' | 'drain' | 'cancel' | 'resume') {
  return new Elysia().post(
    `/lifecycle/offboarding/:caseId/${action}`,
    ({ params, body, request, ...context }) => {
      const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
      const { actor, run } = parseDataLifecycleRouteContext(actorCandidate, runCandidate)
      const idempotencyKey = header(request.headers, 'idempotency-key')
      const expectedResourceVersion = expectedVersion(request.headers)

      return run(
        Effect.gen(function* () {
          const service = yield* DataLifecycleService

          return yield* service.transition(actor, {
            caseId: params.caseId,
            toState: actionState(action),
            reasonClass: body.reasonClass,
            ...(body.metadata === undefined ? undefined : { metadata: body.metadata }),
            expectedResourceVersion,
            idempotencyKey
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ caseId: Schema.String })),
      headers: standard(MutationHeaders),
      body: standard(ActionBody),
      response: { 200: standardResponse(DataLifecycleCase) }
    }
  )
}

export const DataLifecycleActionRoutes = new Elysia()
  .use(actionRoute('reject'))
  .use(actionRoute('drain'))
  .use(actionRoute('cancel'))
  .use(actionRoute('resume'))
