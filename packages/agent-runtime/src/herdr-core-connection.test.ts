import { fileURLToPath } from 'node:url'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'
import { optionalEnv } from './env'
import {
  HerdrCore,
  HerdrCoreConnectionLost,
  HerdrCoreIncompatible,
  HerdrCoreMissing,
  HerdrCoreRpcError,
  herdrCoreLayer,
  updateHerdrCore,
  type HerdrCoreConnection,
  type HerdrCoreValue
} from './herdr-core-connection'
import { makeFakeHerdrCore } from './herdr-core-connection.test-support'
import { endsHerdrCoreSession } from './herdr-core-session.test-support'
import { unixSocketsAllowed } from './unix-sockets.test-support'

const stubCwd = fileURLToPath(new URL('../fixtures', import.meta.url))

const stubArgv = (...flags: string[]) => ['/bin/sh', `${stubCwd}/herdr-core-stub-agent.sh`, ...flags]

const suiteSession = `kitman-test-${process.pid}`

/** A sandboxed check, or any process srt keeps from Unix sockets, reaches no herdr-core socket: only the fake core runs there. */
const realCoreReachable =
  (await Effect.runPromise(optionalEnv('KITMAN_CHECK_SANDBOX'))) === undefined && unixSocketsAllowed

const withoutSession = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'HC_SESSION'))

type Leg = {
  readonly name: string
  readonly layer: Layer.Layer<HerdrCore>
  /** Restarts the core the way `herdr-core update` does: its terminals keep running. */
  readonly restart: Effect.Effect<void, Error>
}

const realLeg: Leg = {
  name: 'real herdr-core',
  layer: herdrCoreLayer({ session: suiteSession }).pipe(Layer.provide(BunServices.layer)),
  restart: runCommand('herdr-core', ['server', 'restart'], { env: { HC_SESSION: suiteSession } }).pipe(
    Effect.asVoid,
    Effect.provide(BunServices.layer)
  )
}

const fakeCore = makeFakeHerdrCore()

const fakeLeg: Leg = { name: 'fake core', layer: fakeCore.layer, restart: fakeCore.restart }

let cases = 0

const caseLabels = () => ({ 'kitman.case': String(++cases) })

/** The sockets a session's core and terminal holders listen on, where herdr-core puts them. */
const sessionSockets = (session: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const runtimeDir = yield* optionalEnv('XDG_RUNTIME_DIR')

    const dir =
      runtimeDir === undefined
        ? path.join(yield* Effect.map(optionalEnv('HOME'), home => home ?? '/'), '.local/state/herdr-core', session)
        : path.join(runtimeDir, 'herdr-core')

    if (!(yield* fs.exists(dir))) return []

    return (yield* fs.readDirectory(dir)).filter(name => name.startsWith(`${session}.`))
  })

const CoreStatus = Schema.fromJsonString(Schema.Struct({ pid: Schema.Finite }))

/** The person's default core's pid, without starting one: `server status` starts a core when none runs. */
const defaultCorePid = Effect.gen(function* () {
  if (!(yield* sessionSockets('default')).includes('default.sock')) return undefined

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const handle = yield* spawner.spawn(
    ChildProcess.make('herdr-core', ['server', 'status', '--json'], { extendEnv: false, env: withoutSession })
  )

  return (yield* Schema.decodeEffect(CoreStatus)(yield* Stream.mkString(Stream.decodeText(handle.stdout)))).pid
}).pipe(Effect.scoped)

let defaultCorePidBefore: number | undefined

const suite = Scope.makeUnsafe()

beforeAll(() =>
  Effect.runPromise(
    (realCoreReachable
      ? Effect.andThen(Scope.provide(endsHerdrCoreSession(suiteSession), suite), defaultCorePid)
      : Effect.undefined
    ).pipe(Effect.provide(BunServices.layer))
  ).then(pid => {
    defaultCorePidBefore = pid
  })
)

const runScopedTerminal = (
  core: HerdrCoreValue,
  connection: HerdrCoreConnection,
  input: Parameters<HerdrCoreConnection['run']>[0]
) =>
  Effect.acquireRelease(connection.run(input), terminal =>
    Effect.scoped(
      core.connect.pipe(
        Effect.flatMap(cleanup =>
          Effect.ignore(cleanup.kill(terminal.address)).pipe(
            Effect.andThen(Effect.ignore(cleanup.rm(terminal.address)))
          )
        ),
        Effect.ignore
      )
    )
  )

// The last real-leg case stops the session's core; this catches a run that skipped or failed before it.
afterAll(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      if (realCoreReachable && (yield* sessionSockets(suiteSession)).length > 0) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* (yield* HerdrCore).connect
            const leftovers = yield* connection.list({ all: true })

            for (const terminal of leftovers) {
              yield* Effect.ignore(connection.kill(terminal.address))
              yield* Effect.ignore(connection.rm(terminal.address))
            }
          }).pipe(Effect.provide(realLeg.layer), Effect.ignore)
        )
      }

      yield* Scope.close(suite, Exit.void)
    }).pipe(Effect.provide(BunServices.layer))
  )
)

describe.each(realCoreReachable ? [realLeg, fakeLeg] : [fakeLeg])('herdr-core connection against the $name', leg => {
  it.live('lists a terminal by label with its argv, cwd, env and labels until it is removed', () =>
    Effect.gen(function* () {
      const core = yield* HerdrCore
      const connection = yield* core.connect
      const labels = caseLabels()

      const other = yield* runScopedTerminal(core, connection, {
        argv: stubArgv(),
        labels: caseLabels(),
        noParent: true
      })

      const started = yield* runScopedTerminal(core, connection, {
        argv: stubArgv(),
        cwd: stubCwd,
        env: { STUB_TITLE: 'title-from-env' },
        labels,
        noParent: true
      })

      yield* connection.wait(started.address, { timeoutSeconds: 10 })

      const expected = { address: started.address, argv: stubArgv(), cwd: stubCwd, labels, title: 'title-from-env' }

      expect(yield* connection.list({ labels })).toEqual([expect.objectContaining(expected)])
      expect(yield* connection.get(started.address)).toMatchObject(expected)

      for (const terminal of [started, other]) {
        yield* connection.kill(terminal.address)
        yield* connection.rm(terminal.address)
      }

      expect(yield* connection.list({ labels, all: true })).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(leg.layer))
  )

  it.live('streams a snapshot holding the first status, then the status changes of a turn', () =>
    Effect.gen(function* () {
      const core = yield* HerdrCore
      const connection = yield* core.connect
      const labels = caseLabels()
      const started = yield* runScopedTerminal(core, connection, { argv: stubArgv(), labels, noParent: true })

      yield* connection.wait(started.address, { timeoutSeconds: 10 })

      const events = yield* Stream.toQueue(core.events({ labels }), { capacity: 'unbounded' })

      expect(yield* Queue.take(events)).toMatchObject({
        type: 'snapshot',
        terminals: [{ address: started.address, status: { state: 'idle' } }]
      })

      const sent = yield* connection.send(started.address, 'go')
      const statuses = []
      let turn = sent.turn

      while (turn === sent.turn) {
        const event = yield* Queue.take(events)

        if (event.type !== 'event' || event.terminal !== started.address) continue

        if (event.kind === 'status') statuses.push(event.data.status)

        if (event.kind === 'turn') turn = Number(event.data.turn)
      }

      expect(statuses).toEqual([{ state: 'working' }, { state: 'done' }])
      expect(turn).toBeGreaterThan(sent.turn)
      yield* connection.kill(started.address)
      yield* connection.rm(started.address)
    }).pipe(Effect.scoped, Effect.provide(leg.layer))
  )

  it.live('answers a list on one connection while a wait holds another', () =>
    Effect.gen(function* () {
      const core = yield* HerdrCore
      const main = yield* core.connect
      const waiting = yield* core.connect
      const labels = caseLabels()
      const started = yield* runScopedTerminal(core, main, { argv: stubArgv(), labels, noParent: true })
      let waitEnded = false

      yield* waiting
        .wait(started.address, { timeoutSeconds: 5, output: 'never printed' })
        .pipe(Effect.ensuring(Effect.sync(() => (waitEnded = true))), Effect.forkScoped)
      // Lets the wait reach the core first.
      yield* Effect.sleep('300 millis')

      expect(yield* main.list({ labels })).toHaveLength(1)
      expect(waitEnded).toBe(false)
      yield* main.kill(started.address)
      yield* main.rm(started.address)
    }).pipe(Effect.scoped, Effect.provide(leg.layer))
  )

  it.live('ends a stub that ignores the stop key with interrupt then kill, and cannot remove it twice', () =>
    Effect.gen(function* () {
      const core = yield* HerdrCore
      const connection = yield* core.connect

      const stopping = yield* runScopedTerminal(core, connection, {
        argv: stubArgv(),
        labels: caseLabels(),
        noParent: true
      })

      const ignoring = yield* runScopedTerminal(core, connection, {
        argv: stubArgv('--ignore-stop'),
        labels: caseLabels(),
        noParent: true
      })

      for (const terminal of [stopping, ignoring]) {
        yield* connection.wait(terminal.address, { timeoutSeconds: 10 })
        yield* connection.interrupt(terminal.address, { timeoutSeconds: 2 })
        // herdr-core reports the interrupt before the program has acted on it; a wait for output ends at its exit.
        yield* connection.wait(terminal.address, { timeoutSeconds: 2, output: 'never printed' })
      }

      expect(yield* connection.get(stopping.address)).toMatchObject({ state: 'finished' })
      expect(yield* connection.get(ignoring.address)).toMatchObject({ state: 'live' })
      yield* connection.kill(ignoring.address)
      expect(yield* connection.get(ignoring.address)).toMatchObject({ state: 'finished' })

      for (const terminal of [stopping, ignoring]) yield* connection.rm(terminal.address)

      const gone = yield* Effect.flip(connection.rm(ignoring.address))

      expect(gone).toBeInstanceOf(HerdrCoreRpcError)
      expect(gone).toMatchObject({ kind: 'not_found' })
    }).pipe(Effect.scoped, Effect.provide(leg.layer))
  )

  it.live('fails open connections and streams as lost when the core restarts, and its terminals live on', () =>
    Effect.gen(function* () {
      const core = yield* HerdrCore
      const connection = yield* core.connect
      const labels = caseLabels()
      const started = yield* runScopedTerminal(core, connection, { argv: stubArgv(), labels, noParent: true })

      yield* connection.wait(started.address, { timeoutSeconds: 10 })

      const events = yield* Stream.toQueue(core.events({ labels }), { capacity: 'unbounded' })

      yield* Queue.take(events)
      yield* leg.restart

      expect(yield* Effect.flip(Effect.forever(Queue.take(events)))).toBeInstanceOf(HerdrCoreConnectionLost)
      expect(yield* Effect.flip(connection.list({ labels }))).toBeInstanceOf(HerdrCoreConnectionLost)

      const survivor = { address: started.address, pid: started.pid }
      const reconnected = yield* core.connect

      expect(yield* reconnected.list({ labels })).toEqual([expect.objectContaining(survivor)])
      expect(yield* Stream.runHead(core.events({ labels }))).toEqual(
        Option.some({ type: 'snapshot', terminals: [expect.objectContaining(survivor)] })
      )
      yield* reconnected.kill(started.address)
      yield* reconnected.rm(started.address)
    }).pipe(Effect.scoped, Effect.provide(leg.layer))
  )
})

describe.skipIf(!realCoreReachable)('the real-core leg', () => {
  it.live('leaves no core running for its own session, and the default core as it was', () =>
    Effect.gen(function* () {
      yield* (yield* HerdrCore).stopServer

      expect(yield* sessionSockets(suiteSession)).toEqual([])
      expect(yield* defaultCorePid).toBe(defaultCorePidBefore)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(realLeg.layer, BunServices.layer)))
  )
})

const methods = [
  'hello',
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

const connectWithPath = (path: string) =>
  Effect.gen(function* () {
    return yield* Effect.flip((yield* HerdrCore).connect)
  }).pipe(
    Effect.scoped,
    Effect.provide(herdrCoreLayer({ env: { ...process.env, PATH: path } }).pipe(Layer.provide(BunServices.layer)))
  )

/** A PATH whose `herdr-core` answers `hello` with `hello` and then says nothing. */
const stubCorePath = (hello: { generation: number; methods: string[]; features: string[] }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-herdr-core-stub-' })

    const result = encodeJsonStringSync({
      version: '9.9.9',
      core: { id: 'stub', name: 'stub' },
      framed: false,
      ...hello
    })

    yield* fs.writeFileString(
      `${dir}/herdr-core`,
      String.raw`#!/bin/sh
read -r request
id=$(printf '%s' "$request" | sed 's/.*"id":\([0-9]*\).*/\1/')
printf '{"jsonrpc":"2.0","id":%s,"result":%s}\n' "$id" '${result}'
cat >/dev/null
`
    )
    yield* fs.chmod(`${dir}/herdr-core`, 0o755)

    return `${dir}:/usr/bin:/bin`
  })

describe('spawning herdr-core', () => {
  it.live("reaches a Step's own session from inside it, and the default core from any other", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-herdr-core-session-' })

      yield* fs.writeFileString(
        `${dir}/herdr-core`,
        `#!/bin/sh\necho "\${HC_SESSION-default}" >> "${dir}/sessions"\necho '{"now":"hc 9.9.9","release":"9.9.9","updated":false}'\n`,
        { mode: 0o755 }
      )

      for (const session of ['kitman-step-0a1b2c3d-0a1b2c3d4e5f', 'someones-session', undefined])
        yield* updateHerdrCore({
          env: { PATH: `${dir}:/usr/bin:/bin`, HC_SESSION: session },
          timeout: '10 seconds'
        })

      expect(yield* fs.readFileString(`${dir}/sessions`)).toBe('kitman-step-0a1b2c3d-0a1b2c3d4e5f\ndefault\ndefault\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refuses a core that speaks another protocol generation, naming it', () =>
    Effect.gen(function* () {
      const error = yield* connectWithPath(
        yield* stubCorePath({ generation: 2, methods, features: ['events', 'status'] })
      )

      expect(error).toBeInstanceOf(HerdrCoreIncompatible)
      expect(error).toMatchObject({ generation: 2 })
      expect(error.message).toContain('generation 2')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refuses a core that lacks a method Kitman uses, naming it', () =>
    Effect.gen(function* () {
      const error = yield* connectWithPath(
        yield* stubCorePath({
          generation: 1,
          methods: methods.filter(method => method !== 'terminal.interrupt'),
          features: ['events', 'status']
        })
      )

      expect(error).toBeInstanceOf(HerdrCoreIncompatible)
      expect(error.message).toContain('terminal.interrupt')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refuses a core that lacks a feature Kitman uses, naming it', () =>
    Effect.gen(function* () {
      const error = yield* connectWithPath(yield* stubCorePath({ generation: 1, methods, features: ['events'] }))

      expect(error).toBeInstanceOf(HerdrCoreIncompatible)
      expect(error.message).toContain('status feature')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails with the install command when herdr-core is not on the PATH', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const error = yield* connectWithPath(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-empty-path-' }))

      expect(error).toBeInstanceOf(HerdrCoreMissing)
      expect(error.message).toContain('curl -fsSL https://releases.herdr.dev/core/install.sh | sh')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
