import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { journalSuccess, mintProgramCredential, type OrchestrationWorkUnit, type ProgramCrash } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { LeaseRevoked } from '@kitman/live/rpc/runner'
import { buildKit } from '@kitman-sh/sdk/build'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { EgressProxyImage, type ContainerRun, type ContainerRunner } from './docker-sandbox'
import { kitmanBundles } from './loop-bundles'
import { programProcessExecutor, type KitWorkUnit } from './program-process'
import { makeReplicaSignals, runReplica, type RunnerReplicaControl } from './runner-replica'
import { onRunnerHost } from './runner-host-cause'
import { commandHostProbe, probeSandboxHost } from './sandbox-host'

class HeartbeatRefused extends Data.TaggedError('HeartbeatRefused')<{ readonly message: string }> {}

const secret = 'program-process-test-secret'

const relayToken = 'relay-token-value'

const Call = Schema.Struct({
  rpc: Schema.String,
  payload: Schema.Unknown,
  credential: Schema.String,
  accepted: Schema.Boolean
})

type Call = typeof Call.Type

const Activity = Schema.Struct({ name: Schema.String, attempt: Schema.Int, exit: Schema.Json })

const ServerLine = Schema.fromJsonString(Schema.Union([Schema.Struct({ port: Schema.Finite }), Call]))

const fixtures = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '../fixtures'))

/** The relay fixture built as ticket 05's build builds a Kit, with this checkout's SDK and Effect installed. */
const buildRelay = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const sdk = path.resolve(import.meta.dirname, '../../sdk')
  const base = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-relay-' })

  yield* fs.makeDirectory(path.join(base, 'node_modules/@kitman-sh'), { recursive: true })
  yield* fs.symlink(sdk, path.join(base, 'node_modules/@kitman-sh/sdk'))
  yield* fs.symlink(yield* fs.realPath(path.join(sdk, 'node_modules/effect')), path.join(base, 'node_modules/effect'))
  yield* fs.copy(path.join(yield* fixtures, 'packages/relay'), path.join(base, 'relay'))

  return yield* buildKit(path.join(base, 'relay'))
}).pipe(Effect.scoped)

/** The in-memory Runner RPC server, the calls it took or refused, and a way to revoke a lease there. */
const rpcServer = Effect.gen(function* () {
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const commands = yield* Queue.unbounded<string>()

  const server = yield* spawner.spawn(
    ChildProcess.make('bun', [path.join(yield* fixtures, 'program-rpc-server.ts'), secret, relayToken], {
      stdin: Stream.encodeText(Stream.fromQueue(commands)),
      stderr: 'inherit'
    })
  )

  const lines = yield* Queue.unbounded<typeof ServerLine.Type>()

  yield* server.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.mapEffect(line => Schema.decodeEffect(ServerLine)(line)),
    Stream.runForEach(line => Queue.offer(lines, line)),
    Effect.forkScoped
  )

  const listening = yield* Queue.take(lines)

  if (!('port' in listening)) return yield* Effect.die('the server did not say its port first')
  const calls: Call[] = []

  return {
    apiUrl: `http://127.0.0.1:${listening.port}`,
    revoke: (leaseId: string) => Queue.offer(commands, `revoke ${leaseId}\n`),
    /** Every call up to and including the first to `rpc`. */
    callsUntil: (rpc: string) =>
      Effect.gen(function* () {
        while (!calls.some(call => call.rpc === rpc)) {
          const line = yield* Queue.take(lines)

          if ('rpc' in line) calls.push(line)
        }

        return [...calls]
      })
  }
})

const workFor = (input: {
  readonly digest: string
  readonly mode: 'write' | 'hold' | 'exit'
  /** The relay Loop by default. */
  readonly loop?: 'relay' | 'reader' | 'prober' | 'missing'
  readonly attempt?: number
  readonly journal?: OrchestrationWorkUnit['journal']
  /** The lease the credential was minted for, when not this one. */
  readonly credentialFor?: string
}): KitWorkUnit => {
  const attempt = input.attempt ?? 1
  const lease = { workUnitId: 'work-1', leaseId: `lease-${attempt}`, fencingToken: `${attempt}` }

  return {
    kind: 'orchestration',
    id: lease.workUnitId,
    teamId: 'team-1',
    runId: 'run-1',
    loopDigest: input.digest,
    input: input.loop === 'reader' ? {} : { mode: input.mode },
    granted: ['agent_work'],
    lease: {
      leaseOwnerId: 'runner-1',
      runnerReplicaId: 'replica-1',
      leaseId: lease.leaseId,
      attempt,
      fencingToken: lease.fencingToken,
      capacitySlot: 'slot-1',
      leaseExpiresAt: '2999-01-01T00:00:00.000Z',
      lastHeartbeatAt: '2026-01-01T00:00:00.000Z'
    },
    journal: input.journal ?? { activities: {}, deferreds: {} },
    program: {
      loopId: input.loop ?? 'relay',
      credential: mintProgramCredential(secret, { ...lease, leaseId: input.credentialFor ?? lease.leaseId })
    }
  }
}

describe('a Kit Run as its own process', () => {
  let built: { readonly bundle: Uint8Array; readonly digest: string }

  beforeAll(
    () => Effect.runPromise(Effect.provide(buildRelay, BunServices.layer)).then(result => void (built = result)),
    120_000
  )

  /** Runs one Work Unit through a replica slot whose executor spawns the bundle, as the CLI Runner does. */
  const replica = (work: KitWorkUnit, apiUrl: string, { settled = false } = {}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const signals = yield* makeReplicaSignals
      const released: string[] = []
      const crashes: (ProgramCrash | undefined)[] = []
      const spawned = yield* Queue.unbounded<ChildProcessSpawner.ChildProcessHandle>()

      const bundles = yield* kitmanBundles({
        fetch: () => Effect.succeed(new TextDecoder().decode(built.bundle)),
        cacheDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-bundles-' })
      })

      const spawner = ChildProcessSpawner.make(command =>
        Effect.tap(realSpawner.spawn(command), handle => Queue.offer(spawned, handle))
      )

      const control: RunnerReplicaControl = {
        heartbeatReplica: () => Effect.void,
        claim: () => Effect.succeed({ workUnit: work }),
        heartbeatWork: () => Effect.void,
        complete: () => Effect.void,
        releaseUnstarted: () => Effect.void,
        release: (workUnitId, _lease, crashed) =>
          Effect.sync(() => {
            released.push(workUnitId)
            crashes.push(crashed)
          })
      }

      // A bundle is a Bun program, as the Runner's own runtime runs it; this test's runtime is Node.
      const execute = programProcessExecutor({ bundles, apiUrl, isSettled: () => Effect.succeed(settled), bun: 'bun' })

      const result = yield* runReplica(
        control,
        {
          execute: claimed =>
            claimed.kind === 'orchestration' && claimed.program !== undefined
              ? execute({ ...claimed, program: claimed.program }).pipe(
                  Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                  Effect.provide(BunServices.layer)
                )
              : Effect.die('expected a Kit Run')
        },
        signals
      ).pipe(Effect.forkScoped)

      return { result, released, crashes, spawned, signals }
    })

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
    >
  ) => Effect.provide(Effect.scoped(effect), BunServices.layer)

  it.live(
    'journal writes and Steps arrive under the program credential, and a suspended program settles its lease',
    () =>
      run(
        Effect.gen(function* () {
          const server = yield* rpcServer
          const work = workFor({ digest: built.digest, mode: 'write' })
          const slot = yield* replica(work, server.apiUrl, { settled: true })
          const calls = yield* server.callsUntil('Suspend')

          expect(yield* Fiber.await(slot.result)).toEqual(Exit.succeed({ status: 'completed', workUnitId: 'work-1' }))
          expect(calls.map(call => [call.rpc, call.accepted])).toEqual([
            ['RecordActivity', true],
            ['StartAgentStep', true],
            ['RecordActivity', true],
            ['Suspend', true]
          ])
          expect(calls.every(call => call.credential === work.program.credential)).toBe(true)
          expect(slot.released).toEqual([])
        })
      ),
    60_000
  )

  it.live(
    'a program call for another lease is refused, and the Runner releases the lease',
    () =>
      run(
        Effect.gen(function* () {
          const server = yield* rpcServer

          const slot = yield* replica(
            workFor({ digest: built.digest, mode: 'write', credentialFor: 'lease-other' }),
            server.apiUrl
          )

          expect((yield* server.callsUntil('RecordActivity')).map(call => call.accepted)).toEqual([false])
          expect(yield* Fiber.await(slot.result)).toEqual(Exit.succeed({ status: 'deferred' }))
          expect(slot.released).toEqual(['work-1'])
        })
      ),
    60_000
  )

  it.live(
    'a program that exits before any Step gives the end of what it wrote beside its exit code',
    () =>
      run(
        Effect.gen(function* () {
          const slot = yield* replica(
            workFor({ digest: built.digest, mode: 'write', loop: 'missing' }),
            'http://127.0.0.1:9'
          )

          expect(yield* Fiber.await(slot.result)).toEqual(Exit.succeed({ status: 'deferred' }))
          expect(slot.crashes).toEqual([
            {
              reason: 'it exited with code 2',
              output: expect.stringMatching(/The Kit carries no Loop "missing"/),
              outputCut: false
            }
          ])
        })
      ),
    60_000
  )

  it.live(
    'a program killed by a signal is reported stopped, not unstarted',
    () =>
      run(
        Effect.gen(function* () {
          const server = yield* rpcServer
          const slot = yield* replica(workFor({ digest: built.digest, mode: 'hold' }), server.apiUrl)
          const program = yield* Queue.take(slot.spawned)

          yield* program.kill({ killSignal: 'SIGKILL' })

          expect(yield* Fiber.await(slot.result)).toEqual(Exit.succeed({ status: 'deferred' }))
          expect(slot.crashes).toEqual([
            expect.objectContaining({ reason: expect.stringMatching(/^it stopped before it exited: .*SIGKILL/) })
          ])
        })
      ),
    60_000
  )

  it.live(
    "the program reads its Loop's Secrets through Config, and no journal write holds a value",
    () =>
      run(
        Effect.gen(function* () {
          const server = yield* rpcServer
          yield* replica(workFor({ digest: built.digest, mode: 'write', loop: 'reader' }), server.apiUrl)
          const calls = yield* server.callsUntil('Suspend')

          expect(calls.map(call => [call.rpc, call.accepted])).toEqual([
            ['ProgramSecrets', true],
            ['RecordActivity', true],
            ['StartAgentStep', true],
            ['RecordActivity', true],
            ['Suspend', true]
          ])
          expect(calls.find(call => call.rpc === 'StartAgentStep')?.payload).toMatchObject({
            prompt: `The token has ${relayToken.length} characters`,
            secrets: ['RELAY_TOKEN']
          })
          expect(encodeUnknownJsonStringSync(calls.map(call => call.payload))).not.toContain(relayToken)
        })
      ),
    60_000
  )

  it.live(
    "another lease's program credential cannot fetch the Secrets",
    () =>
      run(
        Effect.gen(function* () {
          const server = yield* rpcServer

          const slot = yield* replica(
            workFor({ digest: built.digest, mode: 'write', loop: 'reader', credentialFor: 'lease-other' }),
            server.apiUrl
          )

          expect((yield* server.callsUntil('ProgramSecrets')).map(call => [call.rpc, call.accepted])).toEqual([
            ['ProgramSecrets', false]
          ])
          expect(yield* Fiber.await(slot.result)).toEqual(Exit.succeed({ status: 'deferred' }))
          expect(slot.released).toEqual(['work-1'])
        })
      ),
    60_000
  )

  it.live("passes the program its credential and none of the Runner's other environment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const commands: ChildProcess.Command[] = []

      const bundles = yield* kitmanBundles({
        fetch: () => Effect.succeed(new TextDecoder().decode(built.bundle)),
        cacheDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-bundles-' })
      })

      const spawner = ChildProcessSpawner.make(command =>
        Effect.sync(() => void commands.push(command)).pipe(Effect.andThen(Effect.die('not spawned')))
      )

      const work = workFor({ digest: built.digest, mode: 'write' })

      yield* programProcessExecutor({ bundles, apiUrl: 'http://kitman.test', isSettled: () => Effect.succeed(false) })(
        work
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            PATH: '/usr/bin',
            AWS_SECRET_ACCESS_KEY: 'parent-credential',
            CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-planted'
          })
        ),
        Effect.exit
      )

      const [command] = commands
      const options = command?._tag === 'StandardCommand' ? command.options : undefined

      expect(options?.extendEnv).toBe(false)
      expect(options?.env).toEqual({
        PATH: '/usr/bin',
        BUN_BE_BUN: '1',
        KITMAN_LOOP_ID: work.program.loopId,
        KITMAN_API_URL: 'http://kitman.test',
        KITMAN_PROGRAM_CREDENTIAL: work.program.credential,
        KITMAN_PROGRAM_HOSTS: 'kitman.test',
        KITMAN_UNDECLARED_HOSTS: 'warn'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('on a shared Runner', () => {
    /** The Runner's state under a temporary root: its work root, bundle cache with another Run's bundle, and auth store. */
    const runnerState = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-program-runner-' })

      const runner = {
        workRoot: path.join(root, 'work', '.kitman'),
        bundleCache: path.join(root, 'bundles'),
        kitmanConfigDir: path.join(root, 'config', 'kitman'),
        authStore: path.join(root, 'config', 'kitman', 'auth.json')
      }

      const otherBundle = path.join(runner.bundleCache, `${'0'.repeat(64)}.js`)

      yield* fs.makeDirectory(runner.workRoot, { recursive: true })
      yield* fs.makeDirectory(runner.kitmanConfigDir, { recursive: true })
      yield* fs.makeDirectory(runner.bundleCache, { recursive: true })
      yield* fs.writeFileString(runner.authStore, '{"privateKey":"runner-secret"}')
      yield* fs.writeFileString(otherBundle, 'another Run')

      const bundles = yield* kitmanBundles({
        fetch: () => Effect.succeed(new TextDecoder().decode(built.bundle)),
        cacheDir: runner.bundleCache
      })

      return { runner, otherBundle, bundles }
    })

    it.live(
      'in real srt, a program reads its bundle and writes its TMPDIR, and reads no other Runner state',
      ctx =>
        run(
          Effect.gen(function* () {
            const host = yield* probeSandboxHost(yield* commandHostProbe)

            if (!host.backends.includes('srt')) return ctx.skip()
            const server = yield* rpcServer
            const { runner, otherBundle, bundles } = yield* runnerState
            const escape = `${runner.workRoot}/escape`
            const elsewhere = `${yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-elsewhere-' })}/x`

            const work = {
              ...workFor({ digest: built.digest, mode: 'write', loop: 'prober' }),
              input: { read: [runner.authStore, otherBundle], write: [escape, elsewhere] }
            }

            const outcome = yield* programProcessExecutor({
              bundles,
              apiUrl: server.apiUrl,
              isSettled: () => Effect.succeed(true),
              bun: 'bun',
              sandbox: { backend: 'srt', runner }
            })(work)

            const calls = yield* server.callsUntil('FinishProgram')

            expect(outcome).toEqual({ status: 'settled' })
            expect(calls.at(-1)?.payload).toMatchObject({
              outcome: {
                status: 'completed',
                output: {
                  read: { [runner.authStore]: false, [otherBundle]: false },
                  write: { [elsewhere]: false },
                  tmpdir: true
                }
              }
            })
            // srt hides the denied work root behind an empty placeholder, so a write there never reaches it.
            expect(yield* (yield* FileSystem.FileSystem).exists(escape)).toBe(false)
          })
        ),
      120_000
    )

    it.live('in docker, runs the program in the pinned Bun image, with its bundle read-only and the egress proxy', () =>
      run(
        Effect.gen(function* () {
          const { runner, bundles } = yield* runnerState
          const runs: ContainerRun[] = []
          const execs: Parameters<ContainerRunner['exec']>[0][] = []

          const containers: ContainerRunner = {
            cpuTime: () => Effect.undefined,
            createInternalNetwork: () => Effect.void,
            run: input => Effect.sync(() => void runs.push(input)),
            exec: input => Effect.sync(() => (execs.push(input), { exitCode: 0, output: '' })),
            connect: () => Effect.void,
            disconnect: () => Effect.void,
            removeLabelled: () => Effect.void
          }

          const work = {
            ...workFor({ digest: built.digest, mode: 'write' }),
            network: { hosts: ['api.example.com', 'blocked.example.com'] },
            blockedHosts: [{ host: 'blocked.example.com', level: 'workspace' as const }]
          }

          const outcome = yield* programProcessExecutor({
            bundles,
            apiUrl: 'https://kitman.test',
            isSettled: () => Effect.succeed(true),
            sandbox: {
              backend: 'docker',
              docker: { containers, image: 'unused', user: '1000:1000' },
              runnerId: 'runner-1',
              runner
            }
          })(work)

          const bundle = yield* bundles.file(built.digest)
          const [proxy, program] = runs
          const [exec] = execs

          expect(outcome).toEqual({ status: 'settled' })
          expect(proxy?.command.slice(-2)).toEqual(['kitman.test,api.example.com', 'blocked.example.com'])
          expect(program).toMatchObject({ image: EgressProxyImage, user: '1000:1000' })
          expect(program?.mounts).toContainEqual({ source: bundle, target: bundle, readOnly: true })
          expect(exec).toMatchObject({ command: ['bun', bundle], stdin: expect.stringContaining('"runId":"run-1"') })
          expect(exec?.stdin).not.toContain('blockedHosts')
          expect(exec?.env).toMatchObject({
            KITMAN_PROGRAM_CREDENTIAL: work.program.credential,
            KITMAN_PROGRAM_HOSTS: 'kitman.test,api.example.com',
            KITMAN_UNDECLARED_HOSTS: 'fail'
          })
          expect(program?.mounts).toContainEqual({ source: exec?.env.TMPDIR, target: exec?.env.TMPDIR })
          expect(exec?.env.PATH).toBeUndefined()
        })
      )
    )

    it.live.each([
      { exitCode: 0, probe: 'finds it unsettled', isSettled: () => Effect.succeed(false), status: 'deferred' },
      {
        exitCode: 0,
        probe: 'gets no answer',
        isSettled: () => Effect.fail(new HeartbeatRefused({ message: 'stale' })),
        status: 'deferred'
      },
      { exitCode: 1, probe: 'finds it unsettled', isSettled: () => Effect.succeed(false), status: 'deferred' },
      { exitCode: 1, probe: 'finds it settled', isSettled: () => Effect.succeed(true), status: 'settled' }
    ])(
      'reports a program that exited with code $exitCode as $status when the Runner asks after its Work Unit and $probe',
      ({ exitCode, isSettled, status }) =>
        run(
          Effect.gen(function* () {
            const { runner, bundles } = yield* runnerState

            const containers: ContainerRunner = {
              cpuTime: () => Effect.undefined,
              createInternalNetwork: () => Effect.void,
              run: () => Effect.void,
              exec: () => Effect.succeed({ exitCode, output: '' }),
              connect: () => Effect.void,
              disconnect: () => Effect.void,
              removeLabelled: () => Effect.void
            }

            const outcome = yield* programProcessExecutor({
              bundles,
              apiUrl: 'https://kitman.test',
              isSettled,
              sandbox: {
                backend: 'docker',
                docker: { containers, image: 'unused', user: '1000:1000' },
                runnerId: 'runner-1',
                runner
              }
            })(workFor({ digest: built.digest, mode: 'write' }))

            expect(outcome).toEqual(
              status === 'settled'
                ? { status }
                : {
                    status,
                    crashed: {
                      reason: `it exited with code ${exitCode}${exitCode === 0 ? ' without settling its Work Unit' : ''}`
                    }
                  }
            )
          })
        )
    )

    it.live('without srt or docker, runs no program and fails the Run, saying why', () =>
      run(
        Effect.gen(function* () {
          const { runner, bundles } = yield* runnerState

          const outcome = yield* programProcessExecutor({
            bundles,
            apiUrl: 'https://kitman.test',
            isSettled: () => Effect.succeed(false),
            sandbox: { backend: undefined, runner }
          })(workFor({ digest: built.digest, mode: 'write' }))

          expect(outcome).toEqual({
            status: 'failed',
            failureSummary: 'A shared Runner runs programs only in `srt` or `docker`.',
            hostCause: 'sandbox'
          })
        })
      )
    )

    it.live(
      'gives a program back with the host cause when its sandbox cannot start, a full disk before any other',
      () =>
        run(
          Effect.gen(function* () {
            const { runner, bundles } = yield* runnerState

            const crashed = programProcessExecutor({
              bundles,
              apiUrl: 'https://kitman.test',
              isSettled: () => Effect.succeed(false),
              sandbox: { backend: 'srt', runner, srtCommand: ['/nonexistent/srt'] }
            })(workFor({ digest: built.digest, mode: 'write' }))

            const on = (available: number) =>
              onRunnerHost(Effect.succeed([{ paths: ['/work'], available, size: 1024 ** 4 }]))

            expect(yield* on(1024 ** 4)(crashed)).toMatchObject({
              status: 'deferred',
              crashed: { reason: expect.stringMatching(/^it did not start: /u), hostCause: 'sandbox' }
            })
            expect(yield* on(0)(crashed)).toMatchObject({ status: 'deferred', crashed: { hostCause: 'disk_full' } })
          })
        )
    )
  })

  it.live(
    'a revoked lease stops the process',
    () =>
      run(
        Effect.gen(function* () {
          const server = yield* rpcServer
          const slot = yield* replica(workFor({ digest: built.digest, mode: 'hold' }), server.apiUrl)
          const program = yield* Queue.take(slot.spawned)

          expect(yield* program.isRunning).toBe(true)

          yield* server.revoke('lease-1')
          yield* slot.signals.push(LeaseRevoked.make({ workUnitId: 'work-1' }))

          expect(yield* Fiber.await(slot.result)).toEqual(Exit.succeed({ status: 'completed', workUnitId: 'work-1' }))
          expect(yield* program.isRunning).toBe(false)
          expect(slot.released).toEqual([])
        })
      ),
    60_000
  )

  it.live(
    'a process that exits without settling has its lease released',
    () =>
      run(
        Effect.gen(function* () {
          const server = yield* rpcServer
          const slot = yield* replica(workFor({ digest: built.digest, mode: 'exit' }), server.apiUrl)

          expect(yield* Fiber.await(slot.result)).toEqual(Exit.succeed({ status: 'deferred' }))
          expect(slot.released).toEqual(['work-1'])
          expect(slot.crashes).toEqual([
            expect.objectContaining({ reason: expect.stringMatching(/^it exited with code [1-9]\d*$/) })
          ])
        })
      ),
    60_000
  )

  it.live(
    'a replay after a restart continues from the journal',
    () =>
      run(
        Effect.gen(function* () {
          const first = yield* rpcServer
          yield* replica(workFor({ digest: built.digest, mode: 'write' }), first.apiUrl)

          const recorded = yield* Effect.forEach(
            (yield* first.callsUntil('Suspend')).filter(call => call.rpc === 'RecordActivity'),
            call => Schema.decodeUnknownEffect(Activity)(call.payload)
          )

          const restarted = yield* rpcServer

          const work = workFor({
            digest: built.digest,
            mode: 'write',
            attempt: 2,
            journal: {
              activities: Object.fromEntries(recorded.map(entry => [`${entry.name}/${entry.attempt}`, entry.exit])),
              deferreds: { 'agent_work/write': journalSuccess({ text: 'written' }) }
            }
          })

          const slot = yield* replica(work, restarted.apiUrl, { settled: true })
          const calls = yield* restarted.callsUntil('FinishProgram')

          expect(yield* Fiber.await(slot.result)).toEqual(Exit.succeed({ status: 'completed', workUnitId: 'work-1' }))
          expect(calls.map(call => call.rpc)).toEqual(['FinishProgram'])
          expect(calls[0]?.payload).toMatchObject({
            lease: { leaseId: 'lease-2' },
            outcome: { status: 'completed', output: { text: 'written' } }
          })
        })
      ),
    60_000
  )
})
