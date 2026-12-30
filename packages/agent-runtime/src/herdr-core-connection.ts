import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { isStepHerdrCoreSession } from './step-herdr-core'

export const HERDR_CORE_GENERATION = 1

export const HERDR_CORE_INSTALL_COMMAND = 'curl -fsSL https://releases.herdr.dev/core/install.sh | sh'

const requiredFeatures = ['events', 'status']

const requiredMethods = [
  'terminal.run',
  'terminal.list',
  'terminal.get',
  'terminal.send',
  'terminal.wait',
  'terminal.interrupt',
  'terminal.kill',
  'terminal.rm',
  'events.subscribe',
  'server.stop'
]

/** `herdr-core` is not on the PATH. */
export class HerdrCoreMissing extends Data.TaggedError('HerdrCoreMissing') {
  override get message() {
    return `herdr-core is not installed; install it with: ${HERDR_CORE_INSTALL_COMMAND}`
  }
}

/** The core speaks another protocol generation, or lacks a method or feature Kitman uses. */
export class HerdrCoreIncompatible extends Data.TaggedError('HerdrCoreIncompatible')<{
  readonly version: string
  readonly generation: number
  readonly missingMethod?: string
  readonly missingFeature?: string
}> {
  override get message() {
    if (this.generation !== HERDR_CORE_GENERATION)
      return `herdr-core ${this.version} speaks protocol generation ${this.generation}; Kitman speaks generation ${HERDR_CORE_GENERATION}`

    return `herdr-core ${this.version} lacks the ${this.missingMethod === undefined ? `${this.missingFeature} feature` : `${this.missingMethod} method`} Kitman uses`
  }
}

/** The `herdr-core connect` child ended, as it does whenever the core restarts. Terminals keep running. */
export class HerdrCoreConnectionLost extends Data.TaggedError('HerdrCoreConnectionLost')<{ readonly method: string }> {
  override get message() {
    return `the herdr-core connection was lost during ${this.method}`
  }
}

/** herdr-core refused a request; `kind` is its stable error kind, such as `not_found`. */
export class HerdrCoreRpcError extends Data.TaggedError('HerdrCoreRpcError')<{
  readonly method: string
  readonly kind: string
  readonly message: string
  readonly hint?: string
}> {}

/** `herdr-core update` left herdr-core on `version`, for `reason`. */
export class HerdrCoreUpdateFailed extends Data.TaggedError('HerdrCoreUpdateFailed')<{
  readonly version: string
  readonly reason: string
}> {}

export type HerdrCoreRequestError = HerdrCoreConnectionLost | HerdrCoreRpcError

export type HerdrCoreConnectError = HerdrCoreMissing | HerdrCoreIncompatible | HerdrCoreRequestError

const Status = Schema.Struct({ state: Schema.String })

const Screen = Schema.Struct({ text: Schema.String })

const Terminal = Schema.Struct({
  address: Schema.String,
  argv: Schema.Array(Schema.String),
  cwd: Schema.String,
  labels: Schema.Record(Schema.String, Schema.String),
  state: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  title: Schema.optionalKey(Schema.String),
  pid: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  status: Schema.optionalKey(Schema.NullOr(Status)),
  turn: Schema.optionalKey(Schema.Finite),
  exit_code: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  reason: Schema.optionalKey(Schema.NullOr(Schema.String))
})

export type HerdrCoreTerminal = typeof Terminal.Type

const Hello = Schema.Struct({
  generation: Schema.Finite,
  version: Schema.String,
  methods: Schema.Array(Schema.String),
  features: Schema.Array(Schema.String)
})

const Listed = Schema.Struct({ terminals: Schema.Array(Terminal) })

const Removed = Schema.Struct({ removed: Schema.String })

const Interrupted = Schema.Struct({ outcome: Schema.String })

const Stopped = Schema.Struct({ stopped: Schema.Boolean })

const Sent = Schema.Struct({ turn: Schema.Finite, status: Schema.optionalKey(Schema.NullOr(Schema.String)) })

const Subscribed = Schema.Struct({ seq: Schema.Finite, terminals: Schema.Array(Terminal) })

const Notification = Schema.Struct({ method: Schema.String, params: Schema.optionalKey(Schema.Json) })

const Waited = Schema.Struct({ ended: Schema.Boolean, reason: Schema.String })

const ChangeEvent = Schema.Struct({
  seq: Schema.Finite,
  terminal: Schema.String,
  type: Schema.String,
  data: Schema.Record(Schema.String, Schema.Json)
})

const Response = Schema.Struct({
  id: Schema.Finite,
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(
    Schema.Struct({
      message: Schema.String,
      data: Schema.optionalKey(Schema.Struct({ kind: Schema.String, hint: Schema.optionalKey(Schema.String) }))
    })
  )
})

/** One `herdr-core connect` stdio pipe: lines in, lines out. Its scope ends the child. */
export type HerdrCoreTransport = Effect.Effect<
  { readonly write: (line: string) => Effect.Effect<void>; readonly lines: Stream.Stream<string> },
  HerdrCoreMissing,
  Scope.Scope
>

export type HerdrCoreRunInput = {
  readonly argv: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly labels?: Readonly<Record<string, string>>
  readonly name?: string
  /** Not a child of the terminal the caller runs in, so it outlives that terminal. */
  readonly noParent?: boolean
}

/** One connection. herdr-core answers its requests in order, so a long `wait` holds up every request behind it. */
export type HerdrCoreConnection = {
  readonly run: (input: HerdrCoreRunInput) => Effect.Effect<HerdrCoreTerminal, HerdrCoreRequestError>
  readonly list: (filter?: {
    readonly labels?: Readonly<Record<string, string>>
    /** Include finished terminals. */
    readonly all?: boolean
  }) => Effect.Effect<readonly HerdrCoreTerminal[], HerdrCoreRequestError>
  readonly get: (terminal: string) => Effect.Effect<HerdrCoreTerminal, HerdrCoreRequestError>
  /** Presses the stop key and reports what it saw within `timeoutSeconds`; it never escalates. */
  readonly interrupt: (
    terminal: string,
    options?: { readonly timeoutSeconds?: number }
  ) => Effect.Effect<{ readonly outcome: string }, HerdrCoreRequestError>
  /** What the terminal's screen shows now. */
  readonly read: (terminal: string) => Effect.Effect<string, HerdrCoreRequestError>
  /** Hangup, then terminate, then kill. */
  readonly kill: (terminal: string) => Effect.Effect<HerdrCoreTerminal, HerdrCoreRequestError>
  readonly rm: (terminal: string) => Effect.Effect<void, HerdrCoreRequestError>
  /** Pastes `text` and presses Enter; `turn` is the turn when it went in. Refuses a blocked program. */
  readonly send: (
    terminal: string,
    text: string
  ) => Effect.Effect<{ readonly turn: number; readonly status?: string | null }, HerdrCoreRequestError>
  /** Until the program is not working (or prints `output`), it ends, or `timeoutSeconds` pass: then `ended` is false. */
  readonly wait: (
    terminal: string,
    options: { readonly timeoutSeconds: number; readonly output?: string }
  ) => Effect.Effect<{ readonly ended: boolean; readonly reason: string }, HerdrCoreRequestError>
}

/**
 * What `events` yields: a snapshot of the matching terminals, then their changes (`created`, `status`, `turn`,
 * `finished`, `removed`, …). A subscriber that fell behind gets a fresh snapshot to rebuild its view from.
 */
export type HerdrCoreEvent =
  | { readonly type: 'snapshot'; readonly terminals: readonly HerdrCoreTerminal[] }
  | {
      readonly type: 'event'
      readonly terminal: string
      readonly kind: string
      readonly data: JsonObject
    }

export type HerdrCoreValue = {
  readonly connect: Effect.Effect<HerdrCoreConnection, HerdrCoreConnectError, Scope.Scope>
  /** Stops the core and its programs, whatever generation it speaks, and returns once the core has gone. */
  readonly stopServer: Effect.Effect<void, HerdrCoreMissing | HerdrCoreRequestError>
  /** Follows the terminals carrying all of `labels`, on a connection of its own; a core restart fails it. */
  readonly events: (filter?: {
    readonly labels?: Readonly<Record<string, string>>
  }) => Stream.Stream<HerdrCoreEvent, HerdrCoreConnectError>
}

export class HerdrCore extends Context.Service<HerdrCore, HerdrCoreValue>()('HerdrCore') {}

const openConnection = (transport: HerdrCoreTransport) =>
  Effect.gen(function* () {
    const pipe = yield* transport
    const pending = new Map<number, { method: string; deferred: Deferred.Deferred<unknown, HerdrCoreRequestError> }>()
    let lastId = 0
    let lost = false

    const notifications = yield* Queue.unbounded<typeof Notification.Type, HerdrCoreConnectionLost>()
    const ended = yield* Deferred.make<void>()

    const settle = (line: string) =>
      Option.match(Option.flatMap(decodeJsonStringOption(line), Schema.decodeUnknownOption(Response)), {
        onNone: () =>
          Option.match(Option.flatMap(decodeJsonStringOption(line), Schema.decodeUnknownOption(Notification)), {
            onNone: () => Effect.void,
            onSome: notification => Queue.offer(notifications, notification)
          }),
        onSome: response => {
          const request = pending.get(response.id)

          if (request === undefined) return Effect.void
          pending.delete(response.id)

          return response.error === undefined
            ? Deferred.succeed(request.deferred, response.result)
            : Deferred.fail(
                request.deferred,
                new HerdrCoreRpcError({
                  method: request.method,
                  kind: response.error.data?.kind ?? 'unknown',
                  message: response.error.message,
                  ...(response.error.data?.hint === undefined ? undefined : { hint: response.error.data.hint })
                })
              )
        }
      })

    yield* pipe.lines.pipe(
      Stream.runForEach(settle),
      Effect.ensuring(
        Effect.suspend(() => {
          lost = true

          return Effect.forEach(pending.values(), ({ method, deferred }) =>
            Deferred.fail(deferred, new HerdrCoreConnectionLost({ method }))
          ).pipe(
            Effect.andThen(Queue.fail(notifications, new HerdrCoreConnectionLost({ method: 'events.subscribe' }))),
            Effect.andThen(Deferred.succeed(ended, undefined))
          )
        })
      ),
      Effect.forkScoped
    )

    const send = (method: string, params: JsonObject) =>
      Effect.gen(function* () {
        if (lost) return yield* new HerdrCoreConnectionLost({ method })

        const id = ++lastId
        const deferred = yield* Deferred.make<unknown, HerdrCoreRequestError>()

        pending.set(id, { method, deferred })
        yield* pipe.write(encodeJsonStringSync({ jsonrpc: '2.0', id, method, params }))

        return yield* Deferred.await(deferred)
      })

    const request = <S extends Schema.Top & { readonly DecodingServices: never }>(
      method: string,
      schema: S,
      params: JsonObject = {}
    ) =>
      send(method, params).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.catchTag('SchemaError', error =>
          Effect.fail(
            new HerdrCoreRpcError({ method, kind: 'invalid_response', message: `${method}: ${error.message}` })
          )
        )
      )

    return { request, notifications, ended: Deferred.await(ended) }
  })

const checkHello = (hello: typeof Hello.Type) => {
  if (hello.generation !== HERDR_CORE_GENERATION)
    return Effect.fail(new HerdrCoreIncompatible({ version: hello.version, generation: hello.generation }))
  const missingMethod = requiredMethods.find(method => !hello.methods.includes(method))

  if (missingMethod !== undefined)
    return Effect.fail(
      new HerdrCoreIncompatible({ version: hello.version, generation: hello.generation, missingMethod })
    )
  const missingFeature = requiredFeatures.find(feature => !hello.features.includes(feature))

  if (missingFeature !== undefined)
    return Effect.fail(
      new HerdrCoreIncompatible({ version: hello.version, generation: hello.generation, missingFeature })
    )

  return Effect.void
}

const herdrCoreOver = (transport: HerdrCoreTransport): HerdrCoreValue => ({
  connect: Effect.gen(function* () {
    const { request } = yield* openConnection(transport)

    yield* request('hello', Hello).pipe(Effect.flatMap(checkHello))

    return {
      run: input =>
        request('terminal.run', Terminal, {
          argv: input.argv,
          ...(input.cwd === undefined ? undefined : { cwd: input.cwd }),
          ...(input.env === undefined ? undefined : { env: input.env }),
          ...(input.labels === undefined ? undefined : { labels: input.labels }),
          ...(input.name === undefined ? undefined : { name: input.name }),
          no_parent: input.noParent === true
        }),
      list: (filter = {}) =>
        request('terminal.list', Listed, { labels: filter.labels ?? {}, all: filter.all === true }).pipe(
          Effect.map(listed => listed.terminals)
        ),
      get: terminal => request('terminal.get', Terminal, { terminal }),
      read: terminal => request('terminal.read', Screen, { terminal }).pipe(Effect.map(screen => screen.text)),
      interrupt: (terminal, options = {}) =>
        request('terminal.interrupt', Interrupted, {
          terminal,
          ...(options.timeoutSeconds === undefined ? undefined : { timeout: options.timeoutSeconds })
        }),
      kill: terminal => request('terminal.kill', Terminal, { terminal }),
      rm: terminal => request('terminal.rm', Removed, { terminal }).pipe(Effect.asVoid),
      send: (terminal, text) => request('terminal.send', Sent, { terminal, text }),
      wait: (terminal, options) =>
        request('terminal.wait', Waited, {
          terminal,
          timeout: options.timeoutSeconds,
          ...(options.output === undefined ? undefined : { output: options.output })
        })
    } satisfies HerdrCoreConnection
  }),
  stopServer: Effect.gen(function* () {
    const { request, ended } = yield* openConnection(transport)

    yield* request('hello', Schema.Unknown)
    yield* request('server.stop', Stopped)
    yield* ended
  }).pipe(Effect.scoped),
  events: (filter = {}) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { request, notifications } = yield* openConnection(transport)

        yield* request('hello', Hello).pipe(Effect.flatMap(checkHello))

        const subscribed = yield* request('events.subscribe', Subscribed, { labels: filter.labels ?? {} })

        let snapshotSeq = subscribed.seq

        const toEvent = (notification: typeof Notification.Type): HerdrCoreEvent | undefined => {
          if (notification.method === 'missed') {
            const missed = Schema.decodeUnknownOption(Subscribed)(notification.params)

            if (Option.isNone(missed)) return undefined
            snapshotSeq = missed.value.seq

            return { type: 'snapshot', terminals: missed.value.terminals }
          }

          const event = Schema.decodeUnknownOption(ChangeEvent)(notification.params)

          if (notification.method !== 'event' || Option.isNone(event) || event.value.seq <= snapshotSeq)
            return undefined

          return { type: 'event', terminal: event.value.terminal, kind: event.value.type, data: event.value.data }
        }

        const snapshot: HerdrCoreEvent = { type: 'snapshot', terminals: subscribed.terminals }

        return Stream.concat(
          Stream.make(snapshot),
          Stream.fromQueue(notifications).pipe(
            Stream.map(toEvent),
            Stream.filter((event): event is HerdrCoreEvent => event !== undefined)
          )
        )
      })
    )
})

const spawnedTransport = (program: string, args: readonly string[], env: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const input = yield* Queue.unbounded<Uint8Array>()
    const encoder = new TextEncoder()

    const handle = yield* spawner
      .spawn(
        ChildProcess.make(program, args, {
          extendEnv: false,
          env,
          stdin: Stream.fromQueue(input),
          stderr: 'ignore'
        })
      )
      .pipe(
        Effect.catchReason('PlatformError', 'NotFound', () => Effect.fail(new HerdrCoreMissing())),
        Effect.catchTag('PlatformError', Effect.die)
      )

    return {
      write: (line: string) => Effect.asVoid(Queue.offer(input, encoder.encode(`${line}\n`))),
      lines: handle.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.catchCause(() => Stream.empty)
      )
    }
  })

const coreEnv = (options: {
  readonly session?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}) => {
  const env = Object.fromEntries(
    Object.entries(options.env ?? process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && (entry[0] !== 'HC_SESSION' || isStepHerdrCoreSession(entry[1]))
    )
  )

  return options.session === undefined ? env : { ...env, HC_SESSION: options.session }
}

/**
 * Reaches herdr-core through `herdr-core connect`. A shared Runner names its own `session`; a personal Runner names
 * none and reaches the person's default core, or inside a Step or check the one that has. `env` is the whole environment `connect` gets, this process's by default.
 */
export const herdrCoreLayer = (options: {
  readonly session?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}) =>
  Layer.effect(
    HerdrCore,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, spawner =>
      herdrCoreOver(
        spawnedTransport('herdr-core', ['connect'], coreEnv(options)).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
        )
      )
    )
  )

/** Reaches a herdr-core that runs elsewhere through `program`, which runs its `herdr-core connect` there. */
export const herdrCoreThrough = (program: string, args: readonly string[]) =>
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    herdrCoreOver(
      spawnedTransport(program, args, coreEnv({})).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
      )
    )
  )

/** A herdr-core reached through `transport`; the fake core in tests passes its own. */
export const herdrCoreTransportLayer = (transport: HerdrCoreTransport) =>
  Layer.succeed(HerdrCore, herdrCoreOver(transport))

const UpdateRefused = Schema.Struct({
  error: Schema.Struct({ message: Schema.String, hint: Schema.optionalKey(Schema.String) })
})

const refusalReason = (stdout: string) =>
  Option.match(Option.flatMap(decodeJsonStringOption(stdout), Schema.decodeUnknownOption(UpdateRefused)), {
    onNone: () => undefined,
    onSome: ({ error }) => (error.hint ? `${error.message} (${error.hint})` : error.message)
  })

/**
 * Moves herdr-core to the latest release of its protocol generation, restarting the core while its terminals keep
 * running. It never passes `--force`, so it never crosses into another generation.
 */
export const updateHerdrCore = (options: {
  readonly session?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeout: `${number} seconds`
}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const env = coreEnv(options)

    const run = (args: readonly string[]) =>
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make('herdr-core', args, { extendEnv: false, env, stdin: 'ignore' })
        )

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode
          ],
          { concurrency: 3 }
        )

        return { stdout, stderr, exitCode }
      }).pipe(
        Effect.scoped,
        Effect.catchReason('PlatformError', 'NotFound', () => Effect.fail(new HerdrCoreMissing()))
      )

    const reason = yield* run(['update', '--json']).pipe(
      Effect.map(({ stdout, stderr, exitCode }) =>
        exitCode === 0 ? undefined : (refusalReason(stdout) ?? (stderr.trim() || `it exited with code ${exitCode}`))
      ),
      Effect.catchTag('PlatformError', error => Effect.succeed(error.message)),
      Effect.timeoutOrElse({
        duration: options.timeout,
        orElse: () => Effect.succeed(`it did not finish within ${options.timeout}`)
      })
    )

    if (reason === undefined) return

    const version = yield* run(['--version']).pipe(
      Effect.map(({ stdout }) => stdout.trim() || 'an unknown version'),
      Effect.timeout('10 seconds'),
      Effect.orElseSucceed(() => 'an unknown version')
    )

    return yield* new HerdrCoreUpdateFailed({ version, reason: reason.slice(0, 400) })
  })
