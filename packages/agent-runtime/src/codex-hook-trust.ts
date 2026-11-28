import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/** Codex's app-server could not be started or answered a request with an error. */
export class CodexAppServerFailed extends Data.TaggedError('CodexAppServerFailed')<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

export type CodexAppServerConnection = {
  readonly request: (method: string, params: JsonObject) => Effect.Effect<unknown, CodexAppServerFailed>
  readonly notify: (method: string) => Effect.Effect<void, CodexAppServerFailed>
}

type CodexAppServerLauncher = (env: {
  readonly home: string
  readonly codexHome: string
}) => Effect.Effect<
  CodexAppServerConnection,
  CodexAppServerFailed,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
>

const RpcResponse = Schema.Struct({
  id: Schema.Finite,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Struct({ message: Schema.String }))
})

const HooksList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      hooks: Schema.Array(
        Schema.Struct({
          key: Schema.String,
          pluginId: Schema.optional(Schema.NullOr(Schema.String)),
          currentHash: Schema.String,
          trustStatus: Schema.String
        })
      )
    })
  )
})

/** Starts `codex app-server` over stdio for the Codex home Kitman wrote; the scope stops it. */
export const codexAppServer =
  (binary = 'codex'): CodexAppServerLauncher =>
  env =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const input = yield* Queue.unbounded<Uint8Array>()
      const pending = new Map<number, Deferred.Deferred<unknown, CodexAppServerFailed>>()
      let lastId = 0

      const handle = yield* spawner
        .spawn(
          ChildProcess.make(binary, ['app-server'], {
            cwd: env.home,
            extendEnv: true,
            env: { HOME: env.home, CODEX_HOME: env.codexHome },
            stdin: Stream.fromQueue(input),
            stderr: 'ignore'
          })
        )
        .pipe(
          Effect.catchReason('PlatformError', 'NotFound', () =>
            Effect.fail(new CodexAppServerFailed({ reason: `${binary} is not on the PATH` }))
          ),
          Effect.mapError(error => new CodexAppServerFailed({ reason: error.message }))
        )

      const settle = (line: string) =>
        Option.match(Option.flatMap(decodeJsonStringOption(line), Schema.decodeUnknownOption(RpcResponse)), {
          onNone: () => Effect.void,
          onSome: response => {
            const deferred = pending.get(response.id)

            if (deferred === undefined) return Effect.void
            pending.delete(response.id)

            return response.error === undefined
              ? Deferred.succeed(deferred, response.result)
              : Deferred.fail(deferred, new CodexAppServerFailed({ reason: response.error.message }))
          }
        })

      yield* handle.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach(settle),
        Effect.ignore,
        Effect.ensuring(
          Effect.forEach(pending.values(), deferred =>
            Deferred.fail(deferred, new CodexAppServerFailed({ reason: `${binary} app-server exited` }))
          )
        ),
        Effect.forkScoped
      )

      const send = (message: JsonObject) =>
        Queue.offer(input, new TextEncoder().encode(`${encodeJsonStringSync(message)}\n`))

      return {
        request: (method, params) =>
          Effect.gen(function* () {
            const id = ++lastId
            const deferred = yield* Deferred.make<unknown, CodexAppServerFailed>()

            pending.set(id, deferred)
            yield* send({ id, method, params })

            return yield* Deferred.await(deferred).pipe(
              Effect.mapError(error => new CodexAppServerFailed({ reason: `${method}: ${error.message}` }))
            )
          }),
        notify: method => Effect.asVoid(send({ method }))
      } satisfies CodexAppServerConnection
    })

/** How sync reaches Codex's app-server; tests substitute a fake. */
export const CodexAppServer = Context.Reference<CodexAppServerLauncher>('kitman/agent-runtime/CodexAppServer', {
  defaultValue: () => codexAppServer()
})

/**
 * Trusts the current hooks of Kitman's Codex plugins the way `/hooks` does, by asking Codex for their hashes. Returns
 * one warning per plugin when that fails, since Codex then asks the user instead.
 */
export const trustCodexPluginHooks = (input: {
  readonly home: string
  readonly marketplacePath: string
  readonly plugins: readonly string[]
}) =>
  Effect.gen(function* () {
    const launch = yield* CodexAppServer
    const codex = yield* launch({ home: input.home, codexHome: `${input.home}/.codex` })
    const pluginIds = new Set(input.plugins.map(plugin => `${plugin}@kitman`))

    yield* codex.request('initialize', { clientInfo: { name: 'kitman', title: 'Kitman', version: '1' } })
    yield* codex.notify('initialized')

    for (const pluginName of input.plugins)
      yield* codex.request('plugin/install', { marketplacePath: input.marketplacePath, pluginName })

    const listed = yield* Schema.decodeUnknownEffect(HooksList)(
      yield* codex.request('hooks/list', { cwds: [input.home] })
    ).pipe(Effect.mapError(() => new CodexAppServerFailed({ reason: 'hooks/list: unexpected response' })))

    const untrusted = listed.data
      .flatMap(entry => entry.hooks)
      .filter(
        hook =>
          pluginIds.has(hook.pluginId ?? '') && (hook.trustStatus === 'untrusted' || hook.trustStatus === 'modified')
      )

    if (untrusted.length > 0)
      yield* codex.request('config/batchWrite', {
        edits: [
          {
            keyPath: 'hooks.state',
            mergeStrategy: 'upsert',
            value: Object.fromEntries(untrusted.map(hook => [hook.key, { trusted_hash: hook.currentHash }]))
          }
        ],
        reloadUserConfig: true
      })

    return []
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: '1 minute',
      orElse: () => Effect.fail(new CodexAppServerFailed({ reason: 'timed out' }))
    }),
    Effect.catch(error =>
      Effect.succeed(
        input.plugins.map(
          plugin => `Kitman could not record trust for ${plugin}'s hooks (${error.message}); Codex will ask in /hooks.`
        )
      )
    )
  )
