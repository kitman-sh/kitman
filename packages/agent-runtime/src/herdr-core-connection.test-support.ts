import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import type * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Sink from 'effect/Sink'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { HERDR_CORE_GENERATION, herdrCoreTransportLayer, type HerdrCoreTransport } from './herdr-core-connection'

type FakeTerminal = {
  readonly address: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly labels: Readonly<Record<string, string>>
  readonly name: string | null
  readonly pid: number
  readonly ignoresStop: boolean
  state: 'live' | 'finished'
  status: { readonly state: string } | null
  turn: number
  title: string
  exit_code: number | null
  reason: string | null
}

const Labels = Schema.Record(Schema.String, Schema.String)

const Request = Schema.Struct({
  id: Schema.Finite,
  method: Schema.String,
  params: Schema.Struct({
    terminal: Schema.optionalKey(Schema.String),
    argv: Schema.optionalKey(Schema.Array(Schema.String)),
    cwd: Schema.optionalKey(Schema.String),
    env: Schema.optionalKey(Labels),
    labels: Schema.optionalKey(Labels),
    name: Schema.optionalKey(Schema.String),
    all: Schema.optionalKey(Schema.Boolean),
    timeout: Schema.optionalKey(Schema.Finite),
    output: Schema.optionalKey(Schema.String)
  })
})

type Request = typeof Request.Type

class RpcFailure {
  constructor(
    readonly kind: string,
    readonly message: string
  ) {}
}

type Connection = {
  readonly out: Queue.Queue<string, Cause.Done>
  subscription?: Readonly<Record<string, string>>
}

/** How the stand-in program differs from the stub agent. */
export type FakeProgram = {
  /** Reports no status, as Claude Code does at its folder-trust prompt. */
  readonly silent?: boolean
  readonly ignoresStop?: boolean
  /** A send starts a turn that lasts until the test reports its end. */
  readonly holdsTurn?: boolean
  /** A send leaves the status as it was, as a Harness that has not yet picked up the paste. */
  readonly quietSend?: boolean
  /** What `terminal.read` shows. */
  readonly screen?: string
}

const RawRequest = Schema.Struct({ method: Schema.String, params: Schema.Record(Schema.String, Schema.Json) })

const methods = [
  'hello',
  'server.stop',
  'terminal.run',
  'terminal.list',
  'terminal.get',
  'terminal.send',
  'terminal.wait',
  'terminal.interrupt',
  'terminal.read',
  'terminal.kill',
  'terminal.rm',
  'events.subscribe'
]

/**
 * An in-memory herdr-core, held to the real one by `herdr-core-connection.test.ts`. Every terminal runs a stand-in for
 * `fixtures/herdr-core-stub-agent.sh`, which `program` changes for every terminal.
 */
export const makeFakeHerdrCore = (program: FakeProgram = {}) => {
  const terminals = new Map<string, FakeTerminal>()
  const connections = new Set<Connection>()
  const calls: { readonly method: string; readonly params: JsonObject }[] = []
  const answers = new Map<string, number>()
  const waiters: { readonly method: string; readonly count: number; readonly done: Deferred.Deferred<void> }[] = []
  let lastAddress = 0
  let seq = 0
  let reachable = true
  let stalled = false
  let dropping = false
  let generation = HERDR_CORE_GENERATION
  const refused = new Map<string, string>()
  const lostReplies = new Map<string, number>()

  const view = (terminal: FakeTerminal): JsonObject => ({
    address: terminal.address,
    argv: terminal.argv,
    cwd: terminal.cwd,
    labels: terminal.labels,
    name: terminal.name,
    pid: terminal.state === 'live' ? terminal.pid : null,
    state: terminal.state,
    status: terminal.status,
    turn: terminal.turn,
    title: terminal.title,
    exit_code: terminal.exit_code,
    reason: terminal.reason
  })

  const matches = (terminal: FakeTerminal, labels: Readonly<Record<string, string>>) =>
    Object.entries(labels).every(([key, value]) => terminal.labels[key] === value)

  const emit = (terminal: FakeTerminal, type: string, data: JsonObject) =>
    Effect.suspend(() => {
      seq += 1

      const line = encodeJsonStringSync({
        jsonrpc: '2.0',
        method: 'event',
        params: { seq, terminal: terminal.address, type, data }
      })

      return Effect.forEach(connections, connection =>
        !dropping && connection.subscription !== undefined && matches(terminal, connection.subscription)
          ? Queue.offer(connection.out, line)
          : Effect.void
      )
    })

  let turnEnded = false

  const report = (terminal: FakeTerminal, state: string) =>
    Effect.suspend(() => {
      const turnEnds = terminal.status?.state === 'working' && state !== 'working'

      terminal.status = { state }

      return emit(terminal, 'status', { status: terminal.status, reported: true, records: {} }).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (!turnEnds) return Effect.void

            terminal.turn += 1
            turnEnded = true

            return emit(terminal, 'turn', { state, turn: terminal.turn })
          })
        )
      )
    })

  const finish = (terminal: FakeTerminal, reason: string, exitCode: number | null) =>
    Effect.suspend(() => {
      terminal.state = 'finished'
      terminal.reason = reason
      terminal.exit_code = exitCode
      terminal.status = null

      return emit(terminal, 'finished', { exit_code: exitCode, reason })
    })

  const find = (key: string | undefined): Effect.Effect<FakeTerminal, RpcFailure> => {
    const terminal = [...terminals.values()].find(candidate => candidate.address === key || candidate.name === key)

    return terminal === undefined
      ? Effect.fail(new RpcFailure('not_found', `no terminal "${key}"`))
      : Effect.succeed(terminal)
  }

  const listed = (labels: Readonly<Record<string, string>>, all: boolean) =>
    [...terminals.values()].flatMap(terminal =>
      (all || terminal.state === 'live') && matches(terminal, labels) ? [view(terminal)] : []
    )

  const answer = (connection: Connection, { method, params }: Request): Effect.Effect<JsonValue, RpcFailure> => {
    switch (method) {
      case 'hello':
        return Effect.succeed({
          generation,
          version: 'fake',
          core: { id: 'fake', name: 'fake' },
          framed: false,
          features: ['events', 'status'],
          methods
        })
      case 'terminal.run':
        return Effect.gen(function* () {
          lastAddress += 1

          const terminal: FakeTerminal = {
            address: `t${lastAddress}`,
            argv: params.argv ?? [],
            cwd: params.cwd ?? '/',
            labels: params.labels ?? {},
            name: params.name ?? null,
            pid: 100_000 + lastAddress,
            ignoresStop: program.ignoresStop === true || params.argv?.includes('--ignore-stop') === true,
            state: 'live',
            status: null,
            turn: 0,
            title: params.env?.STUB_TITLE ?? '',
            exit_code: null,
            reason: null
          }

          terminals.set(terminal.address, terminal)
          yield* emit(terminal, 'created', { argv: terminal.argv, cwd: terminal.cwd, labels: terminal.labels })

          if (program.silent !== true) yield* report(terminal, 'idle')

          return view(terminal)
        })
      case 'terminal.list':
        return Effect.succeed({
          terminals: listed(params.labels ?? {}, params.all === true),
          hidden_finished: 0,
          machines: []
        })
      case 'terminal.get':
        return Effect.map(find(params.terminal), view)
      case 'terminal.send':
        return Effect.gen(function* () {
          const terminal = yield* find(params.terminal)

          if (terminal.status?.state === 'blocked')
            return yield* Effect.fail(new RpcFailure('blocked', `${terminal.address} is blocked`))

          const sent = { started: true, status: terminal.status?.state ?? null, turn: terminal.turn }

          if (program.quietSend === true) return sent

          yield* report(terminal, 'working')

          if (program.holdsTurn !== true) yield* report(terminal, 'done')

          return sent
        })
      case 'terminal.read':
        return Effect.succeed({
          complete: true,
          how: 'screen',
          text: program.screen ?? '  Do you want to proceed?\n  token=abc123\n'
        })
      case 'terminal.interrupt':
        return Effect.gen(function* () {
          const terminal = yield* find(params.terminal)

          if (!terminal.ignoresStop) yield* finish(terminal, 'exited', 0)

          return { key: 'esc', outcome: 'stopped' }
        })
      case 'terminal.wait':
        return Effect.gen(function* () {
          const terminal = yield* find(params.terminal)

          // The stand-in prints nothing, so a wait for output lasts until it ends or the timeout.
          const holds =
            terminal.state === 'live' && (params.output !== undefined || terminal.status?.state === 'working')

          if (holds) yield* Effect.sleep(Duration.seconds(params.timeout ?? 0))

          return {
            terminal: terminal.address,
            ended: !holds,
            reason: holds ? 'timeout' : 'status',
            turn: terminal.turn
          }
        })
      case 'terminal.kill':
        return Effect.gen(function* () {
          const terminal = yield* find(params.terminal)

          if (terminal.state === 'live') yield* finish(terminal, 'killed', null)

          return view(terminal)
        })
      case 'terminal.rm':
        return Effect.gen(function* () {
          const terminal = yield* find(params.terminal)

          if (terminal.state === 'live')
            return yield* Effect.fail(new RpcFailure('live', `${terminal.address} is still running`))

          terminals.delete(terminal.address)
          yield* emit(terminal, 'removed', {})

          return { removed: terminal.address }
        })
      case 'events.subscribe':
        return Effect.sync(() => {
          connection.subscription = params.labels ?? {}

          return { seq, terminals: listed(connection.subscription, true) }
        })
      case 'server.stop':
        return Effect.as(stop, { stopped: true })
      default:
        return Effect.fail(new RpcFailure('unknown_method', `unknown method "${method}"`))
    }
  }

  const reply = (connection: Connection, request: Request) =>
    Effect.suspend(() => {
      const kind = refused.get(request.method)

      return kind === undefined ? answer(connection, request) : Effect.fail(new RpcFailure(kind, kind))
    }).pipe(
      Effect.map(result => ({ jsonrpc: '2.0', id: request.id, result })),
      Effect.catch(failure =>
        Effect.succeed({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32000, message: failure.message, data: { kind: failure.kind } }
        })
      ),
      Effect.flatMap(response => {
        const count = (answers.get(request.method) ?? 0) + 1

        answers.set(request.method, count)

        if (lostReplies.get(request.method) !== count)
          return Effect.asVoid(Queue.offer(connection.out, encodeJsonStringSync(response)))

        lostReplies.delete(request.method)

        return Effect.asVoid(dropConnections)
      }),
      Effect.andThen(
        Effect.suspend(() => {
          const count = answers.get(request.method) ?? 0

          return Effect.forEach(waiters, waiter =>
            waiter.method === request.method && waiter.count <= count
              ? Deferred.succeed(waiter.done, undefined)
              : Effect.void
          )
        })
      )
    )

  const dropConnections = Effect.suspend(() => {
    const dropped = [...connections]

    connections.clear()

    return Effect.forEach(dropped, connection => Queue.end(connection.out))
  })

  const stop = Effect.andThen(
    dropConnections,
    Effect.sync(() => terminals.clear())
  )

  const transport: HerdrCoreTransport = Effect.gen(function* () {
    const connection: Connection = { out: yield* Queue.unbounded<string, Cause.Done>() }
    const requests = yield* Queue.unbounded<Request>()

    if (!reachable) {
      yield* Queue.end(connection.out)

      return { write: () => Effect.void, lines: Stream.fromQueue(connection.out) }
    }

    if (stalled) return { write: () => Effect.void, lines: Stream.never }

    connections.add(connection)
    yield* Effect.addFinalizer(() => Effect.sync(() => connections.delete(connection)))
    // herdr-core answers one connection's requests in order.
    yield* Queue.take(requests).pipe(
      Effect.flatMap(request => reply(connection, request)),
      Effect.forever,
      Effect.forkScoped
    )

    return {
      write: (line: string) => {
        const json = decodeJsonStringOption(line)

        Option.map(Option.flatMap(json, Schema.decodeUnknownOption(RawRequest)), call => calls.push(call))

        return Option.match(Option.flatMap(json, Schema.decodeUnknownOption(Request)), {
          onNone: () => Effect.void,
          onSome: request => (connections.has(connection) ? Effect.asVoid(Queue.offer(requests, request)) : Effect.void)
        })
      },
      lines: Stream.fromQueue(connection.out)
    }
  })

  const live = (address: string) =>
    find(address).pipe(
      Effect.filterOrElse(
        terminal => terminal.state === 'live',
        () => Effect.die(new Error(`${address} has finished`))
      ),
      Effect.orDie
    )

  /** `real`, but for each `herdr-core connect` in an Environment, which reaches this core. */
  const reachedThrough = (real: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
    ChildProcessSpawner.make(command => {
      if (!ChildProcess.isStandardCommand(command) || command.args.at(-1) !== 'connect') return real.spawn(command)

      return Effect.gen(function* () {
        const pipe = yield* Effect.orDie(transport)
        const { stdin } = command.options

        if (Stream.isStream(stdin))
          yield* stdin.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(pipe.write),
            Effect.ignore,
            Effect.forkScoped
          )

        const stdout = pipe.lines.pipe(
          Stream.map(line => `${line}\n`),
          Stream.encodeText
        )

        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout,
          stderr: Stream.empty,
          all: stdout,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void)
        })
      })
    })

  return {
    layer: herdrCoreTransportLayer(transport),
    reachedThrough,
    /** Every request the core received, in order. */
    calls,
    /** Once the core has answered `count` requests of `method`. */
    answered: (method: string, count = 1) =>
      Effect.suspend(() => {
        if ((answers.get(method) ?? 0) >= count) return Effect.void

        return Effect.flatMap(Deferred.make<void>(), done => {
          waiters.push({ method, count, done })

          return Deferred.await(done)
        })
      }),
    /** Whether any terminal's agent has finished a turn. */
    turnEnded: Effect.sync(() => turnEnded),
    /** Ends every connection, as `herdr-core server restart` does, and keeps every terminal running. */
    restart: dropConnections,
    /** While true, connections open and nothing answers them, as a core stuck starting up. */
    setStalled: (value: boolean) => Effect.sync(() => void (stalled = value)),
    /** Speaks another protocol generation in `hello`. */
    setGeneration: (value: number) => Effect.sync(() => void (generation = value)),
    /** Refuses every `method` request with `kind`. */
    refuse: (method: string, kind: string) => Effect.sync(() => void refused.set(method, kind)),
    /** Answers `method` requests again after `refuse`. */
    allow: (method: string) => Effect.sync(() => void refused.delete(method)),
    /** The `count`th `method` request takes effect, then the core restarts before replying. */
    loseReply: (method: string, count = 1) => Effect.sync(() => void lostReplies.set(method, count)),
    /** While false, every connection ends at once, as a `connect` that cannot reach a core does. */
    setReachable: (value: boolean) =>
      Effect.suspend(() => {
        reachable = value

        return value ? Effect.void : dropConnections
      }),
    report: (address: string, state: string): Effect.Effect<void> =>
      Effect.asVoid(Effect.flatMap(live(address), terminal => report(terminal, state))),
    exit: (address: string): Effect.Effect<void> =>
      Effect.asVoid(Effect.flatMap(live(address), terminal => finish(terminal, 'exited', 0))),
    /** Its program is lost and, as under herdr-app's `keep`, a shell takes its place. */
    lose: (address: string): Effect.Effect<void> =>
      Effect.asVoid(
        Effect.flatMap(live(address), terminal => {
          terminal.status = null

          return emit(terminal, 'lost', {})
        })
      ),
    /** Subscribers miss the events `effect` causes, then each gets `missed` with a fresh snapshot. */
    behind: (effect: Effect.Effect<void>) =>
      Effect.gen(function* () {
        dropping = true
        yield* Effect.ensuring(
          effect,
          Effect.sync(() => (dropping = false))
        )
        yield* Effect.forEach(connections, connection =>
          connection.subscription === undefined
            ? Effect.void
            : Queue.offer(
                connection.out,
                encodeJsonStringSync({
                  jsonrpc: '2.0',
                  method: 'missed',
                  params: { seq, terminals: listed(connection.subscription, true) }
                })
              )
        )
      })
  }
}
