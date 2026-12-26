import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Stdio from 'effect/Stdio'
import * as Stream from 'effect/Stream'
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'

/**
 * An npm registry serving the directory at argv[2], read on each request: `<name>.json` lists a package's latest
 * and next versions and each version's `dist` but its tarball, `<name>@<version>.tgz` its tarball, names URI-encoded. Prints `{"port":…}`
 * once listening, and exits when its stdin closes, as the pipe to the test process does however that process ends.
 */
const directory = process.argv[2] ?? ''

const Index = Schema.Struct({
  latest: Schema.optionalKey(Schema.String),
  next: Schema.optionalKey(Schema.String),
  versions: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))
})

const decodeIndex = Schema.decodeEffect(Schema.fromJsonString(Index))

const serve = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const request = yield* HttpServerRequest.HttpServerRequest
  const url = decodeURIComponent(request.url)
  const tarball = /^\/-\/(.+)\/([^/]+)\.tgz$/u.exec(url)

  if (tarball !== null)
    return HttpServerResponse.uint8Array(
      yield* fs.readFile(path.join(directory, `${encodeURIComponent(tarball[1] ?? '')}@${tarball[2] ?? ''}.tgz`))
    )

  const name = url.slice(1)
  const index = yield* decodeIndex(yield* fs.readFileString(path.join(directory, `${encodeURIComponent(name)}.json`)))

  return HttpServerResponse.jsonUnsafe({
    name,
    'dist-tags': {
      ...(index.latest === undefined ? undefined : { latest: index.latest }),
      ...(index.next === undefined ? undefined : { next: index.next })
    },
    versions: Object.fromEntries(
      Object.entries(index.versions).map(([version, dist]) => [
        version,
        {
          name,
          version,
          dist: {
            ...dist,
            tarball: `http://${request.headers.host}/-/${encodeURIComponent(name)}/${version}.tgz`
          }
        }
      ])
    )
  })
}).pipe(Effect.orElseSucceed(() => HttpServerResponse.text('{}', { status: 404 })))

const listening = Effect.gen(function* () {
  const address = (yield* HttpServer.HttpServer).address

  if (!('port' in address)) return

  const line = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ port: Schema.Finite })))({
    port: address.port
  })

  yield* Effect.sync(() => process.stdout.write(`${line}\n`))
}).pipe(Layer.effectDiscard)

const served = HttpRouter.serve(HttpRouter.add('GET', '/*', serve), {
  disableLogger: true,
  disableListenLog: true
}).pipe(
  Layer.merge(listening),
  Layer.provide(BunHttpServer.layer({ port: 0, hostname: '127.0.0.1' })),
  Layer.provide(BunServices.layer),
  Layer.launch
)

const stdinClosed = Effect.flatMap(Stdio.Stdio, ({ stdin }) => Effect.ignore(Stream.runDrain(stdin)))

Effect.raceFirst(served, stdinClosed).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)
