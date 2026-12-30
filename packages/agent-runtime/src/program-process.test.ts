import * as BunServices from '@effect/platform-bun/BunServices'
import { beforeAll, describe, expect, it } from '@effect/vitest'
import { journalSuccess, type ProgramCrash } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { LeaseRevoked } from '@kitman/live/rpc/runner'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { type ChildProcess, ChildProcessSpawner } from 'effect/process'
import { EgressProxyImage, type ContainerRun, type ContainerRunner } from './docker-sandbox'
import { EngineRefused } from './environment/engine'
import { kitmanBundles } from './loop-bundles'
import { buildRelayKit, RecordedActivity, relayToken, rpcServer, workFor } from './kit-program.test-support'
import type { ProgramEnvironments } from './program-environments'
import { programEngine } from './program-environments.test-support'
import { programProcessExecutor, type KitWorkUnit } from './program-process'
import { makeReplicaSignals, runReplica, type RunnerReplicaControl } from './runner-replica'
import { onRunnerHost } from './runner-host-cause'
import { commandHostProbe, probeSandboxHost } from './sandbox-host'

class HeartbeatRefused extends Data.TaggedError('HeartbeatRefused')<{ readonly message: string }> {}

describe('a Kit Run as its own process', () => {
  let built: { readonly bundle: Uint8Array; readonly digest: string }

  beforeAll(
    () => Effect.runPromise(Effect.provide(buildRelayKit, BunServices.layer)).then(result => void (built = result)),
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

    it.live(
      'in vm, runs a Loop to its Output in an Environment of its own, which is deleted after it',
      () =>
        run(
          Effect.gen(function* () {
            const server = yield* rpcServer
            const { runner, bundles } = yield* runnerState
            const { engine, memory, made, files, process } = yield* programEngine()
            const { environments, programs } = yield* process

            const work = {
              ...workFor({ digest: built.digest, mode: 'write', loop: 'prober' }),
              input: { read: [], write: [] },
              network: { hosts: ['api.example.com', 'blocked.example.com'] },
              blockedHosts: [{ host: 'blocked.example.com', level: 'workspace' as const }]
            }

            const outcome = yield* programProcessExecutor({
              bundles,
              apiUrl: server.apiUrl,
              isSettled: () => Effect.succeed(true),
              sandbox: { backend: 'vm', environments: programs, runner }
            })(work)

            expect(outcome).toEqual({ status: 'settled' })
            expect((yield* server.callsUntil('FinishProgram')).at(-1)?.payload).toMatchObject({
              outcome: { status: 'completed', output: { tmpdir: true } }
            })
            expect(made).toMatchObject([
              {
                runnerId: 'runner-1',
                work: { kind: 'program', runId: 'run-1', workUnitId: 'work-1' },
                cpus: 1,
                memory: 1,
                mounts: [{ target: '/opt/kitman' }, { target: '/opt/kitman-program' }],
                network: { allowed: ['127.0.0.1', 'api.example.com'], blocked: work.blockedHosts }
              }
            ])

            const [command] = memory.ran
            expect(command?.command.join(' ')).not.toContain(work.program.credential)
            expect(command?.env).toMatchObject({
              BUN_BE_BUN: '1',
              KITMAN_LOOP_ID: 'prober',
              KITMAN_PROGRAM_CREDENTIAL: work.program.credential,
              KITMAN_PROGRAM_HOSTS: '127.0.0.1,api.example.com',
              KITMAN_UNDECLARED_HOSTS: 'fail',
              TMPDIR: '/tmp'
            })
            expect(yield* engine.list({})).toEqual([])
            expect(yield* (yield* FileSystem.FileSystem).readDirectory(files.programs)).toEqual([])

            const told: unknown[] = []
            yield* environments.report(ends => Effect.sync(() => void told.push(...ends)))
            expect(told).toMatchObject([{ workUnitId: 'work-1', backend: 'vm', end: 'ended' }])
          })
        ),
      60_000
    )

    it.live(
      'in vm, gives a program that exits before any Step back with its exit code and the end of what it wrote',
      () =>
        run(
          Effect.gen(function* () {
            const { runner, bundles } = yield* runnerState
            const { programs } = yield* (yield* programEngine()).process

            const outcome = yield* programProcessExecutor({
              bundles,
              apiUrl: 'http://127.0.0.1:9',
              isSettled: () => Effect.succeed(false),
              sandbox: { backend: 'vm', environments: programs, runner }
            })(workFor({ digest: built.digest, mode: 'write', loop: 'missing' }))

            expect(outcome).toEqual({
              status: 'deferred',
              crashed: {
                reason: 'it exited with code 2',
                output: expect.stringMatching(/The Kit carries no Loop "missing"/),
                outputCut: false
              }
            })
          })
        ),
      60_000
    )

    it.live.each(['vm_exited', 'out_of_memory'] as const)(
      'in vm, reports a program whose Environment ends under it stopped, and its Environment lost: %s',
      loss =>
        run(
          Effect.gen(function* () {
            const { runner, bundles } = yield* runnerState
            const begun = yield* Deferred.make<string>()

            const { engine, memory, process } = yield* programEngine({
              before: ({ environment, print }) =>
                print('about to work\n').pipe(
                  Effect.andThen(Deferred.succeed(begun, environment)),
                  Effect.andThen(Effect.never)
                )
            })

            const { environments, programs } = yield* process

            const running = yield* Effect.forkChild(
              programProcessExecutor({
                bundles,
                apiUrl: 'http://127.0.0.1:9',
                isSettled: () => Effect.succeed(false),
                sandbox: { backend: 'vm', environments: programs, runner }
              })(workFor({ digest: built.digest, mode: 'hold' }))
            )

            const environment = yield* Deferred.await(begun)
            yield* Effect.sleep('50 millis')
            yield* memory.kill(environment, loss)

            expect(yield* Fiber.join(running)).toEqual({
              status: 'deferred',
              crashed: {
                reason:
                  loss === 'vm_exited'
                    ? expect.stringMatching(/^it stopped before it exited: its Environment was lost: /u)
                    : 'it ran out of memory with 1 GiB',
                output: 'about to work',
                outputCut: false,
                ...(loss === 'vm_exited' ? undefined : { outOfMemory: { work: { kind: 'program' }, memoryMib: 1024 } })
              }
            })
            expect(yield* engine.list({})).toEqual([])

            const told: unknown[] = []
            yield* environments.report(ends => Effect.sync(() => void told.push(...ends)))
            expect(told).toMatchObject([{ workUnitId: 'work-1', end: 'lost', loss }])
          })
        )
    )

    it.live(
      'in vm, refuses a Loop that opens the network by name, and gives one back whose Environment does not start',
      () =>
        run(
          Effect.gen(function* () {
            const { runner, bundles } = yield* runnerState

            const { made, process } = yield* programEngine({
              on: engine => ({
                ...engine,
                start: () => Effect.fail(new EngineRefused({ operation: 'start an Environment', reason: 'no KVM' }))
              })
            })

            const { programs } = yield* process

            const execute = programProcessExecutor({
              bundles,
              apiUrl: 'https://kitman.test',
              isSettled: () => Effect.succeed(false),
              sandbox: { backend: 'vm', environments: programs, runner }
            })

            const work = workFor({ digest: built.digest, mode: 'write' })

            expect(yield* execute({ ...work, network: 'open' })).toEqual({
              status: 'failed',
              failureSummary: 'The Loop opens the network, which `vm` cannot do; it needs a Runner that uses `docker`.'
            })
            expect(made).toEqual([])
            expect(yield* execute(work)).toEqual({
              status: 'deferred',
              crashed: { reason: expect.stringMatching(/^it did not start: .*no KVM/u), hostCause: 'sandbox' }
            })
          })
        )
    )

    it.live(
      'in vm, reaches Kitman at a private address by its port, and refuses one Egress does not take by name',
      () =>
        run(
          Effect.gen(function* () {
            const { runner, bundles } = yield* runnerState

            const { made, process } = yield* programEngine({
              on: engine => ({
                ...engine,
                start: () => Effect.fail(new EngineRefused({ operation: 'start an Environment', reason: 'no KVM' }))
              })
            })

            const { programs } = yield* process

            const at = (apiUrl: string, storageOrigin: string) =>
              programProcessExecutor({
                bundles,
                apiUrl,
                isSettled: () => Effect.succeed(false),
                sandbox: { backend: 'vm', environments: programs, runner }
              })({ ...workFor({ digest: built.digest, mode: 'write' }), storageOrigin })

            yield* at('https://10.0.0.5', 'http://192.168.1.10')
            yield* at('http://[fd12::4]', 'https://storage.kitman.test:9000')
            expect(made.map(({ network }) => network)).toMatchObject([
              { allowed: ['10.0.0.5', '192.168.1.10'], privateHosts: ['10.0.0.5:443', '192.168.1.10:80'] },
              { allowed: ['storage.kitman.test'], privateHosts: ['[fd12::4]:80', 'storage.kitman.test:9000'] }
            ])

            expect(yield* at('http://kitman:3000', 'https://storage.kitman.test')).toEqual({
              status: 'deferred',
              crashed: {
                reason: expect.stringContaining('only by a name with a dot or an IP address, not by kitman:3000'),
                hostCause: 'sandbox'
              }
            })
            expect(yield* at('https://kitman.test', 'http://localhost')).toMatchObject({
              crashed: { reason: expect.stringContaining('not by localhost:80') }
            })
            expect(made).toHaveLength(2)
          })
        )
    )

    it.live(
      'in vm, replays a program that ran out of memory from its journal with twice the memory, to its Output',
      () =>
        run(
          Effect.gen(function* () {
            const { runner, bundles } = yield* runnerState

            const { made, process } = yield* programEngine({
              runsOutOfMemory: ({ environment }) => environment === 'environment-1'
            })

            const { programs } = yield* process
            const before = yield* rpcServer

            const attempt = (apiUrl: string, work: KitWorkUnit, settled: boolean, memoryMib?: number) =>
              programProcessExecutor({
                bundles,
                apiUrl,
                isSettled: () => Effect.succeed(settled),
                sandbox: {
                  backend: 'vm',
                  environments: programs,
                  runner,
                  ...(memoryMib === undefined ? undefined : { memoryMib })
                }
              })(work)

            const first = yield* attempt(before.apiUrl, workFor({ digest: built.digest, mode: 'write' }), false)

            expect(first).toMatchObject({
              status: 'deferred',
              crashed: {
                reason: 'it ran out of memory with 1 GiB',
                outOfMemory: { work: { kind: 'program' }, memoryMib: 1024 }
              }
            })

            const recorded = yield* Effect.forEach(
              (yield* before.callsUntil('Suspend')).filter(call => call.rpc === 'RecordActivity'),
              call => Schema.decodeUnknownEffect(RecordedActivity)(call.payload)
            )

            const after = yield* rpcServer

            const again = workFor({
              digest: built.digest,
              mode: 'write',
              journal: {
                activities: Object.fromEntries(recorded.map(entry => [`${entry.name}/${entry.attempt}`, entry.exit])),
                deferreds: { 'agent_work/write': journalSuccess({ text: 'written' }) }
              }
            })

            expect(yield* attempt(after.apiUrl, again, true, 2048)).toEqual({ status: 'settled' })
            const calls = yield* after.callsUntil('FinishProgram')
            expect(calls.map(call => call.rpc)).toEqual(['FinishProgram'])
            expect(calls[0]?.payload).toMatchObject({ outcome: { status: 'completed', output: { text: 'written' } } })
            expect(made.map(({ memory }) => memory)).toEqual([1, 2])
          })
        ),
      60_000
    )

    it.live(
      'in vm, deletes at its start the Environments an earlier process left, and finishes the Run from its journal',
      () =>
        run(
          Effect.gen(function* () {
            const { runner, bundles } = yield* runnerState
            const { engine, files, process } = yield* programEngine()
            const bundle = yield* bundles.file(built.digest)

            const attempt = (programs: ProgramEnvironments, apiUrl: string, work: KitWorkUnit) =>
              programProcessExecutor({
                bundles,
                apiUrl,
                isSettled: () => Effect.succeed(true),
                sandbox: { backend: 'vm', environments: programs, runner }
              })(work)

            const before = yield* rpcServer
            const { programs: killed } = yield* process
            yield* attempt(killed, before.apiUrl, workFor({ digest: built.digest, mode: 'write' }))

            const recorded = yield* Effect.forEach(
              (yield* before.callsUntil('Suspend')).filter(call => call.rpc === 'RecordActivity'),
              call => Schema.decodeUnknownEffect(RecordedActivity)(call.payload)
            )

            // Nothing closes the scope of a process that is killed.
            yield* killed
              .forProgram({ runId: 'run-1', workUnitId: 'work-1' }, { allowed: [], blocked: [] }, bundle)
              .pipe(Scope.provide(yield* Scope.make()))

            yield* Effect.forkDetach(killed.keepSpare({ isWanted: () => true, fits: Effect.succeed(true) }))
            yield* Effect.repeat(engine.list({ kind: 'spare' }), { until: found => found[0]?.state === 'running' })
            expect(yield* engine.list({})).toHaveLength(2)

            const { environments, programs } = yield* process
            yield* environments.sweep(() => Effect.succeed([]))
            yield* programs.removeLeftBundles

            expect(yield* engine.list({})).toEqual([])
            expect(yield* (yield* FileSystem.FileSystem).readDirectory(files.programs)).toEqual([])

            const after = yield* rpcServer

            const again = workFor({
              digest: built.digest,
              mode: 'write',
              attempt: 2,
              journal: {
                activities: Object.fromEntries(recorded.map(entry => [`${entry.name}/${entry.attempt}`, entry.exit])),
                deferreds: { 'agent_work/write': journalSuccess({ text: 'written' }) }
              }
            })

            expect(yield* attempt(programs, after.apiUrl, again)).toEqual({ status: 'settled' })
            const calls = yield* after.callsUntil('FinishProgram')
            expect(calls.map(call => call.rpc)).toEqual(['FinishProgram'])
            expect(calls[0]?.payload).toMatchObject({ outcome: { status: 'completed', output: { text: 'written' } } })
          })
        ),
      60_000
    )

    it.live('without vm, srt or docker, runs no program and fails the Run, saying why', () =>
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
            failureSummary: 'A shared Runner runs programs only in `vm`, `srt` or `docker`.',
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
            call => Schema.decodeUnknownEffect(RecordedActivity)(call.payload)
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
