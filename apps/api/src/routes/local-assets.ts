import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createPublicRouteContextParser, routeContextCandidates } from './route-context'
import * as Effect from 'effect/Effect'
import { Elysia } from 'elysia'
import { HttpError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { AssetStorageService } from '../services/asset-storage.service'

type LocalAssetRouteContext = {
  readonly run: RunEffect<AssetStorageService>
}

const parseLocalAssetRouteContext = createPublicRouteContextParser<LocalAssetRouteContext>()

/**
 * The addresses `makeLocalObjectStorage` hands out. As with a bucket's, the address is the permission: it is random, for
 * one object and method, and soon ends. The CLI and the Runner send nothing else with it, so nobody has to be signed in.
 */
export const LocalAssetRoutes = new Elysia({ tags: ['Local Assets'] })
  .put(
    '/_local-assets/:token',
    ({ params, request, ...context }) => {
      const { run: runCandidate } = routeContextCandidates(context)
      const { run } = parseLocalAssetRouteContext(runCandidate)
      const contentType = request.headers.get('content-type') ?? 'application/octet-stream'
      const declaredLength = request.headers.get('content-length')

      return run(
        Effect.gen(function* () {
          const stored = yield* Effect.gen(function* () {
            const storage = yield* AssetStorageService

            if (declaredLength !== null) {
              const contentLength = Number(declaredLength)

              if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
                return yield* new HttpError(400, 'bad_request', 'Local asset Content-Length is invalid')
              }

              if (contentLength > storage.maxBytes) {
                return yield* new HttpError(
                  413,
                  'payload_too_large',
                  `Asset byteSize exceeds maximum of ${storage.maxBytes}`
                )
              }
            }

            const body =
              request.body ??
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.close()
                }
              })

            return yield* storage.putLocalObject({ token: params.token, contentType, body })
          })

          return new Response(null, { status: 204, headers: { etag: stored.etag } })
        })
      )
    },
    {
      // The built API otherwise reads a text, JSON or form file first and leaves its stream locked.
      parse: 'none',
      params: standard(Schema.Struct({ token: Schema.String })),
      response: { 204: standardResponse(Schema.Void) }
    }
  )
  .get(
    '/_local-assets/:token',
    ({ params, request, ...context }) => {
      const { run: runCandidate } = routeContextCandidates(context)
      const { run } = parseLocalAssetRouteContext(runCandidate)
      const range = request.headers.get('range')

      return run(
        Effect.gen(function* () {
          const asset = yield* Effect.gen(function* () {
            const storage = yield* AssetStorageService

            return yield* storage.getLocalObject({ token: params.token, ...(range === null ? undefined : { range }) })
          })

          return new Response(asset.body, {
            status: asset.range === undefined ? 200 : 206,
            headers: {
              'content-type': asset.contentType,
              'content-disposition': asset.contentDisposition,
              'accept-ranges': 'bytes',
              ...(asset.range === undefined
                ? undefined
                : {
                    'content-range': `bytes ${asset.range.start}-${asset.range.end}/${asset.range.total}`,
                    'content-length': String(asset.range.end - asset.range.start + 1)
                  })
            }
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ token: Schema.String }))
    }
  )
