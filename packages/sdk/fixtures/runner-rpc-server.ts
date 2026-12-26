import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { RunnerAuthentication, RunnerRpcError, RunnerRpcs } from '@kitman/live/rpc/runner'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { HttpRouter, HttpServer } from 'effect/http'
import { RpcSerialization, RpcServer } from 'effect/rpc'
import { launchUntilStdinCloses } from './until-stdin-closes'

/**
 * An in-memory Runner RPC server for program host tests. Prints `{"port":…}` once listening, then one JSON line per
 * call: the procedure, its payload and its headers. Journal writes, suspend and finish succeed; anything else is
 * refused. Exits when its stdin closes.
 */
const accepted = new Set(['RecordActivity', 'DeferredDone', 'ScheduleClock', 'Suspend', 'FinishProgram'])

const Line = Schema.Union([
  Schema.Struct({ port: Schema.Finite }),
  Schema.Struct({ rpc: Schema.String, payload: Schema.Unknown, headers: Schema.Record(Schema.String, Schema.String) })
])

const printLine = (value: typeof Line.Type) =>
  Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Line))(value), line =>
    Effect.sync(() => process.stdout.write(`${line}\n`))
  )

const reveal = (headers: Readonly<Record<string, string | Redacted.Redacted>>) =>
  Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, Redacted.isRedacted(value) ? Redacted.value(value) : value])
  )

const recorded = Layer.succeed(RunnerAuthentication)(
  RunnerAuthentication.of((effect, { rpc, payload, headers }) =>
    printLine({ rpc: rpc._tag, payload, headers: reveal(headers) }).pipe(
      Effect.orDie,
      Effect.andThen(
        accepted.has(rpc._tag)
          ? effect
          : Effect.fail(new RunnerRpcError({ code: 'unsupported', message: `${rpc._tag} is not served`, status: 501 }))
      )
    )
  )
)

// SAFETY: the middleware answers every procedure; an accepted one needs no result.
const handlers = RunnerRpcs.toLayer(
  Object.fromEntries([...RunnerRpcs.requests.keys()].map(tag => [tag, () => Effect.void])) as never
)

const listening = Effect.gen(function* () {
  const server = yield* HttpServer.HttpServer
  const address = server.address

  if ('port' in address) yield* Effect.orDie(printLine({ port: address.port }))
}).pipe(Layer.effectDiscard)

HttpRouter.serve(
  RpcServer.layerHttp({ group: RunnerRpcs, path: '/v1/runners/rpc' }).pipe(
    Layer.provide([handlers, recorded, RpcSerialization.layerJson])
  ),
  { disableLogger: true, disableListenLog: true }
).pipe(
  Layer.merge(listening),
  Layer.provide(BunHttpServer.layer({ port: 0 })),
  launchUntilStdinCloses,
  Effect.provide(BunServices.layer),
  BunRuntime.runMain
)
