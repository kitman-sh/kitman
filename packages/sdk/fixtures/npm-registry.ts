import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { digestSha512 } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { launchUntilStdinCloses } from './until-stdin-closes'

/**
 * An npm registry serving the tarball at argv[2] as <argv[3]>@1.0.0. Prints `{"port":…}` once listening, and exits when
 * its stdin closes.
 */
const tarballPath = process.argv[2] ?? ''

const name = process.argv[3] ?? 'npm-skills'

const tarball = `/${name}/-/${name}-1.0.0.tgz`

const routes = Layer.unwrap(
  Effect.map(
    Effect.flatMap(FileSystem.FileSystem, fs => fs.readFile(tarballPath)),
    bytes =>
      Layer.mergeAll(
        HttpRouter.add('GET', tarball, HttpServerResponse.uint8Array(bytes)),
        HttpRouter.add(
          'GET',
          `/${name}`,
          Effect.map(HttpServerRequest.HttpServerRequest, request =>
            HttpServerResponse.jsonUnsafe({
              name,
              'dist-tags': { latest: '1.0.0' },
              versions: {
                '1.0.0': {
                  name,
                  version: '1.0.0',
                  dist: {
                    tarball: `http://${request.headers.host}${tarball}`,
                    integrity: `sha512-${digestSha512(bytes, 'base64')}`
                  }
                }
              }
            })
          )
        )
      )
  )
)

const listening = Effect.gen(function* () {
  const address = (yield* HttpServer.HttpServer).address

  if (!('port' in address)) return

  const line = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ port: Schema.Finite })))({
    port: address.port
  })

  yield* Effect.sync(() => process.stdout.write(`${line}\n`))
}).pipe(Layer.effectDiscard)

HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
  Layer.merge(listening),
  Layer.provide(BunHttpServer.layer({ port: 0 })),
  Layer.provide(BunServices.layer),
  launchUntilStdinCloses,
  Effect.provide(BunServices.layer),
  BunRuntime.runMain
)
