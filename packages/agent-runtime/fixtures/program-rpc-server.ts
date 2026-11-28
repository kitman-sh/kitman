import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunStdio from '@effect/platform-bun/BunStdio'
import { programCredentialMatches } from '@kitman/core'
import { RunnerAuthentication, RunnerRpcError, RunnerRpcs } from '@kitman/live/rpc/runner'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import * as Stdio from 'effect/Stdio'
import * as Stream from 'effect/Stream'
import { HttpRouter, HttpServer } from 'effect/http'
import { RpcSerialization, RpcServer } from 'effect/rpc'

/**
 * An in-memory Runner RPC server for program process tests. It takes a program call only with a program credential
 * minted, under the secret its first argument names, for the lease the call names, and not once that lease was revoked
 * by a `revoke <leaseId>` line on stdin. Its second argument is the value of the Secret `RELAY_TOKEN`. Prints
 * `{"port":…}` once listening, then one JSON line per call.
 */
const secret = process.argv[2] ?? ''

/** The value ProgramSecrets hands out for the Secret `RELAY_TOKEN`. */
const relayToken = process.argv[3] ?? ''

const Lease = Schema.Struct({ workUnitId: Schema.String, leaseId: Schema.String, fencingToken: Schema.String })

const Line = Schema.Union([
  Schema.Struct({ port: Schema.Finite }),
  Schema.Struct({ rpc: Schema.String, payload: Schema.Unknown, credential: Schema.String, accepted: Schema.Boolean })
])

const printLine = (value: typeof Line.Type) =>
  Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Line))(value), line =>
    Effect.sync(() => process.stdout.write(`${line}\n`))
  )

const revoked = new Set<string>()

const bearerOf = (header: string | Redacted.Redacted | undefined) =>
  (Redacted.isRedacted(header) ? Redacted.value(header) : (header ?? '')).replace(/^Bearer /, '')

const checked = Layer.succeed(RunnerAuthentication)(
  RunnerAuthentication.of((effect, { rpc, payload, headers }) =>
    Effect.gen(function* () {
      const credential = bearerOf(headers.authorization)
      const lease = Schema.decodeUnknownOption(Schema.Struct({ lease: Lease }))(payload)

      const accepted =
        Option.isSome(lease) &&
        !revoked.has(lease.value.lease.leaseId) &&
        programCredentialMatches(secret, credential, lease.value.lease)

      yield* Effect.orDie(printLine({ rpc: rpc._tag, payload, credential, accepted }))

      if (!accepted)
        return yield* new RunnerRpcError({ code: 'runner_call_refused', message: `${rpc._tag} refused`, status: 403 })

      return yield* effect
    })
  )
)

/** What the procedures a program reads answer; every other procedure succeeds with nothing. */
const results = new Map([
  ['StartAgentStep', { stepAttemptId: 'attempt-1' }],
  ['ProgramSecrets', { RELAY_TOKEN: relayToken }]
])

// SAFETY: each result has its procedure's success type.
const handlers = RunnerRpcs.toLayer(
  Object.fromEntries([...RunnerRpcs.requests.keys()].map(tag => [tag, () => Effect.succeed(results.get(tag))])) as never
)

const listening = Effect.gen(function* () {
  const server = yield* HttpServer.HttpServer
  const address = server.address

  if ('port' in address) yield* Effect.orDie(printLine({ port: address.port }))
}).pipe(Layer.effectDiscard)

const revocations = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio

  yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(line =>
      Effect.sync(() => {
        const [command, leaseId] = line.split(' ')

        if (command === 'revoke' && leaseId !== undefined) revoked.add(leaseId)
      })
    ),
    Effect.forkScoped
  )
}).pipe(Layer.effectDiscard, Layer.provide(BunStdio.layer))

HttpRouter.serve(
  RpcServer.layerHttp({ group: RunnerRpcs, path: '/v1/runners/rpc' }).pipe(
    Layer.provide([handlers, checked, RpcSerialization.layerJson])
  ),
  { disableLogger: true, disableListenLog: true }
).pipe(
  Layer.merge(listening),
  Layer.merge(revocations),
  Layer.provide(BunHttpServer.layer({ port: 0 })),
  Layer.launch,
  BunRuntime.runMain
)
