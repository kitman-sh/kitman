import { describe, expect, it, vi } from '@effect/vitest'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- stands in for the Engine's service on its Unix socket
import { createServer } from 'node:http'
// The CLI loads it on first use, which would run while the test clock moves.
import { hostname } from 'node:os'
import {
  dockerCheckDaemon,
  readHostPressureSample,
  type RunnerContainers,
  runnerSliceName
} from '@kitman/agent-runtime'
import { HerdrCore, type HerdrCoreValue, updateHerdrCore } from '@kitman/agent-runtime/herdr-core-connection'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import { type CommandWork, type VerificationWorkUnit, type WorkUnit } from '@kitman/core'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { makeRunnerRpcClient, type RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Queue from 'effect/Queue'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import {
  ContainerMarkers,
  OpenRunnerRpc,
  RunnerDockerDaemon,
  RunnerHostPressureReader,
  RunnerKvmDevice,
  RunnerProcCgroupFile,
  RunnerMachine,
  RunnerMachineSizeReader,
  RunnerStepContainers,
  RunnerSupervision,
  runEffect,
  SandboxHostProbe
} from './commands'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import { OpenRunnerEngine } from './runner-engine'
import { UpdateHerdrCore } from './runner-startup'
import { RootDockerSocket } from './accepted-deploys'
import { CliError } from './errors'
import { ServiceManager } from './init'
import { generateAgentKeyPair } from './mcp-auth'
import {
  apiUrl,
  at,
  type Call,
  defaultSettings,
  fakeKitman,
  personalRunner,
  prependToPath,
  setPath,
  srtHost,
  storeRunnerCredential,
  withSettings,
  createRunnerStartWork,
  replicaCapacities,
  scopedMachine,
  onCore,
  type FakeCore,
  asShared,
  agentStep,
  verification,
  fakeRunnerRpc,
  heartbeatProblems
} from './runner-start.test-support'
import {
  cliTest,
  type CliTestServices,
  exists,
  failureMessage,
  fakeFetch,
  fakeServiceManager,
  loggedErrors,
  makeDir,
  readText,
  withFetch,
  writeText
} from './test-support'

const { work, start, settle } = createRunnerStartWork()

const importKey = crypto.subtle.importKey.bind(crypto.subtle)

const sign = crypto.subtle.sign.bind(crypto.subtle)

vi.spyOn(crypto.subtle, 'importKey').mockImplementation((...args: Parameters<typeof importKey>) =>
  work.during(importKey(...args))
)

vi.spyOn(crypto.subtle, 'sign').mockImplementation((...args) => work.during(sign(...args)))

describe('the process kitman runner start runs its Runner in', () => {
  /** `runner start` as a person runs it; the programs it starts, none of which runs. */
  const started = (args: readonly string[], markers: readonly string[]) =>
    Effect.gen(function* () {
      const kitman = fakeKitman()
      const programs: (readonly string[])[] = []
      yield* storeRunnerCredential

      const failure = yield* failureMessage(
        runEffect(['runner', 'start', ...args]).pipe(
          withFetch(kitman.fetch),
          Effect.provideService(RunnerSupervision, 'worker'),
          Effect.provideService(ContainerMarkers, markers),
          Effect.provideService(OpenRunnerRpc, () => Effect.fail(new CliError({ message: 'no RPC' }))),
          Effect.provideService(SandboxHostProbe, Effect.succeed(srtHost)),
          Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
            ChildProcessSpawner.make(command => {
              if (!ChildProcess.isStandardCommand(command) || command.command !== process.execPath)
                return spawner.spawn(command)

              programs.push(command.args.map(String))

              return spawner.spawn(ChildProcess.make('false', []))
            })
          )
        )
      )

      return { failure, programs, routes: kitman.calls.map(({ route }) => route) }
    })

  it.live('is a worker of its own on a machine, started with the same arguments', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const args = ['runner-1', '--api-url', apiUrl]
        const { failure, programs, routes } = yield* started(args, [])

        expect(programs).toHaveLength(1)
        expect(programs[0]?.slice(-5)).toEqual(['runner', 'start', ...args])
        expect(routes).toEqual([])
        expect(failure).toContain('exited with code 1')
      })
    )
  )

  it.live('is itself in a container', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* writeText(`${home}/.dockerenv`, '')
        const { programs, routes } = yield* started(['runner-1', '--api-url', apiUrl], [`${home}/.dockerenv`])

        expect(programs).toEqual([])
        expect(routes).toContain('POST /v1/runners/runner-1/replicas')
      })
    )
  )

  it.live('is itself with a credential file', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const file = `${home}/runner.json`
        const keyPair = yield* generateAgentKeyPair

        yield* writeText(
          file,
          encodeJsonStringSync({ apiUrl, runnerId: 'runner-1', agentId: 'agent-1', hostId: 'host-1', ...keyPair })
        )

        const { programs, routes } = yield* started(['--credential-file', file], [])

        expect(programs).toEqual([])
        expect(routes).toContain('POST /v1/runners/runner-1/replicas')
      })
    )
  )
})

/**
 * A `herdr-core` on 0.1.14 whose `update` logs its arguments and `HC_SESSION` to `herdr-core.log`, then runs `update`.
 */
const stubHerdrCore = (home: string, update: string) =>
  Effect.gen(function* () {
    yield* makeDir(`${home}/bin`)
    yield* writeText(
      `${home}/bin/herdr-core`,
      [
        '#!/bin/sh',
        'if [ "$1" = --version ]; then echo "hc 0.1.14"; exit 0; fi',
        `echo "$* HC_SESSION=\${HC_SESSION-unset}" >> "${home}/herdr-core.log"`,
        update,
        ''
      ].join('\n'),
      { mode: 0o755 }
    )

    yield* Effect.acquireRelease(
      Effect.sync(() => prependToPath(`${home}/bin`)),
      previous => Effect.sync(() => setPath(previous))
    )
  })

const updateFails = (reason: { readonly message: string; readonly hint?: string }) =>
  `echo '${encodeJsonStringSync({ error: { kind: 'refused', hint: '', ...reason } })}'; exit 1`

/** `core`, recording at each connection whether `herdr-core update` had run by then. */
const recordingUpdates = (core: FakeCore, home: string, updatedAtConnect: boolean[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const value = yield* Effect.provide(Effect.service(HerdrCore), core.layer)

    return {
      ...value,
      connect: Effect.andThen(
        fs.exists(`${home}/herdr-core.log`).pipe(
          Effect.orDie,
          Effect.flatMap(updated => Effect.sync(() => updatedAtConnect.push(updated)))
        ),
        value.connect
      )
    } satisfies HerdrCoreValue
  })

describe('a Runner set to vm that cannot run it', () => {
  const noKvm = Effect.provideService(
    RunnerKvmDevice,
    Effect.succeed({ open: Effect.succeed<KvmAccess>({ kind: 'missing' }) })
  )

  const sandboxMissing = { code: 'sandbox_missing', message: expect.stringMatching(/`vm`.*KVM/u) }

  const kvmMissing = {
    backend: 'vm',
    missing: expect.arrayContaining([expect.stringContaining('KVM')])
  }

  const heartbeatsOf = (calls: readonly Call[]) =>
    calls.flatMap(call => (call.route === 'POST /v1/runners/runner-1/heartbeat' ? [call.body] : []))

  const sharedRunner = { ...personalRunner, ownership: { kind: 'team', teamId: 'team-1' } }

  const runnerWith = (runner: typeof personalRunner | typeof sharedRunner, settings: Partial<typeof defaultSettings>) =>
    fakeKitman(route =>
      route === 'POST /v1/runners/runner-1/heartbeat'
        ? Response.json({ ...runner, settings: { ...defaultSettings, ...settings } })
        : undefined
    )

  for (const { runs, runner, settings, applied } of [
    { runs: 'agents and checks', runner: personalRunner, settings: { sandbox: 'vm' }, applied: { sandbox: 'srt' } },
    {
      runs: 'checks alone',
      runner: personalRunner,
      settings: { checkSandbox: 'vm' },
      applied: { sandbox: 'srt', checkSandbox: 'srt' }
    },
    {
      runs: 'the agents and checks of a shared Runner',
      runner: sharedRunner,
      settings: { sandbox: 'vm' },
      applied: { sandbox: 'srt' }
    }
  ] as const)
    it.live(`falls back to srt without KVM for ${runs}, and reports sandbox_missing naming KVM`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          const kitman = runnerWith(runner, settings)
          yield* storeRunnerCredential
          yield* failureMessage(start(kitman.fetch).pipe(onCore(makeFakeHerdrCore()), noKvm))

          const heartbeat = heartbeatsOf(kitman.calls)[1]

          expect(heartbeat).toMatchObject({
            problems: expect.arrayContaining([
              expect.objectContaining(sandboxMissing),
              expect.objectContaining({ code: 'no_kvm' })
            ]),
            appliedSettings: applied,
            capabilities: {
              sandboxBackends: ['srt'],
              sandboxUnavailable: [expect.objectContaining({ backend: 'docker' }), kvmMissing],
              runs: { stepKinds: expect.any(Array), sandboxBackends: ['srt'] }
            }
          })
        })
      )
    )

  it.live('stops with every Problem when it has no sandbox to fall back to', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = runnerWith(personalRunner, { sandbox: 'vm' })
        yield* storeRunnerCredential

        yield* failureMessage(start(kitman.fetch, undefined, () => Effect.succeed(false)).pipe(noKvm))

        expect(kitman.calls).toHaveLength(2)
        expect(kitman.calls[1]?.body).toMatchObject({
          problems: [expect.objectContaining(sandboxMissing), expect.objectContaining({ code: 'no_kvm' })]
        })
      })
    )
  )

  it.live('with nothing set, reports the settings and backends it did before vm', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = runnerWith(personalRunner, {})
        yield* storeRunnerCredential
        yield* failureMessage(start(kitman.fetch).pipe(noKvm))

        const heartbeat = heartbeatsOf(kitman.calls)[1]

        expect(heartbeat).toMatchObject({
          problems: [],
          appliedSettings: { sandbox: 'srt' },
          capabilities: { executionBackends: ['host'], sandboxBackends: ['srt'], runs: { sandboxBackends: ['srt'] } }
        })
        expect(encodeUnknownJsonStringSync(heartbeat)).not.toMatch(/checkSandbox|"vm"|KVM/u)
      })
    )
  )

  it.effect('takes a change to vm while it runs, keeping its sandbox and reporting what is missing', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let settings: Partial<typeof defaultSettings> = {}

        const kitman = fakeKitman(route =>
          route === 'POST /v1/runners/runner-1/heartbeat'
            ? Response.json({ ...personalRunner, settings: { ...defaultSettings, ...settings } })
            : undefined
        )

        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)

        const runner = yield* Effect.forkChild(start(kitman.fetch, rpc.open).pipe(onCore(makeFakeHerdrCore()), noKvm))

        /** The first heartbeat that says `text`, or none, `within` so many more. */
        const heartbeatSaying = (says: (text: string) => boolean, within = 3) =>
          Effect.gen(function* () {
            const seen = heartbeatsOf(kitman.calls).length

            for (let seconds = 0; seconds <= 60; seconds += 1) {
              yield* settle
              const sent = heartbeatsOf(kitman.calls).slice(seen, seen + within)
              const found = sent.find(body => body !== undefined && says(encodeUnknownJsonStringSync(body)))

              if (found !== undefined || sent.length === within) return found
              yield* TestClock.adjust('1 second')
            }

            return yield* Effect.die('no heartbeat came')
          })

        const missing = (text: string) => text.includes('sandbox_missing') && text.includes('KVM')

        expect(yield* heartbeatSaying(missing)).toBeUndefined()
        settings = { checkSandbox: 'vm' }

        expect(yield* heartbeatSaying(missing)).toMatchObject({
          appliedSettings: { sandbox: 'srt', checkSandbox: 'srt' },
          problems: expect.arrayContaining([
            expect.objectContaining(sandboxMissing),
            expect.objectContaining({ code: 'no_kvm' })
          ])
        })

        settings = {}

        expect(yield* heartbeatSaying(text => !missing(text) && !text.includes('no_kvm'))).toBeDefined()
        yield* Fiber.interrupt(runner)
      })
    )
  )

  describe('what it may use of its machine', () => {
    const gib = 1024 ** 3
    const machine = { cores: 24, memoryBytes: 64 * gib, machineCores: 24, machineMemoryBytes: 64 * gib }

    /** Starts a Runner on a 64 GiB machine where others and its own slice use so much; `beat` is its next heartbeat. */
    const running = (kitman: ReturnType<typeof fakeKitman>, used: { othersGib: number; runnerGib: number }) =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)

        const fiber = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(RunnerMachineSizeReader, () => machine),
            Effect.provideService(RunnerHostPressureReader, () => ({
              memory: {
                totalBytes: 64 * gib,
                availableBytes: (64 - used.othersGib - used.runnerGib) * gib,
                swapTotalBytes: 0,
                swapFreeBytes: 0
              },
              runnerMemoryBytes: used.runnerGib * gib
            }))
          )
        )

        const beat = Effect.gen(function* () {
          const seen = heartbeatsOf(kitman.calls).length

          for (let seconds = 0; seconds <= 60; seconds += 1) {
            yield* settle
            const sent = heartbeatsOf(kitman.calls)[seen]

            if (sent !== undefined) return sent
            yield* TestClock.adjust('1 second')
          }

          return yield* Effect.die('no heartbeat came')
        })

        return { beat, stop: Fiber.interrupt(fiber) }
      })

    it.effect('on auto, falls by the 10 GiB another process takes in the next heartbeat, and rises again after', () =>
      cliTest(() =>
        Effect.gen(function* () {
          const used = { othersGib: 4, runnerGib: 1 }
          const runner = yield* running(fakeKitman(withSettings(() => ({}))), used)
          const reports = (memoryGib: number) => ({ appliedSettings: { memoryGib } })

          // Its first heartbeat, before it knows its settings, reports none.
          yield* runner.beat
          expect(yield* runner.beat).toMatchObject(reports(53.6))

          used.othersGib += 10
          expect(yield* runner.beat).toMatchObject(reports(43.6))

          // Its own Environments take 20 GiB, which counts as no one else's.
          used.runnerGib += 20
          expect(yield* runner.beat).toMatchObject({
            appliedSettings: { memoryGib: 43.6, othersUse: { memoryGib: 14 } }
          })

          used.othersGib -= 10
          expect(yield* runner.beat).toMatchObject(reports(53.6))
          yield* runner.stop
        })
      )
    )

    it.effect('takes a number at its next heartbeat, never above its machine, and offers the same slots', () =>
      cliTest(() =>
        Effect.gen(function* () {
          let settings: Partial<typeof defaultSettings> = {}
          const kitman = fakeKitman((route, nth) => withSettings(() => settings)(route, nth))
          const runner = yield* running(kitman, { othersGib: 60, runnerGib: 1 })

          yield* runner.beat
          yield* runner.beat
          settings = { memoryGib: 100, cpuCores: 2 }
          yield* runner.beat

          expect(yield* runner.beat).toMatchObject({ appliedSettings: { memoryGib: 64, cpuCores: 2 } })
          yield* runner.stop
          expect(new Set(replicaCapacities(kitman.calls))).toEqual(new Set([1]))
        })
      )
    )

    it.effect('reports none to a control plane from before these settings, which would refuse them', () =>
      cliTest(() =>
        Effect.gen(function* () {
          const { memoryGib: _memory, cpuCores: _cores, ...before } = defaultSettings

          const kitman = fakeKitman(route =>
            route === 'POST /v1/runners/runner-1/heartbeat'
              ? Response.json({ ...personalRunner, settings: before })
              : undefined
          )

          const runner = yield* running(kitman, { othersGib: 4, runnerGib: 1 })

          for (let beats = 0; beats < 3; beats += 1)
            expect(encodeUnknownJsonStringSync(yield* runner.beat)).not.toMatch(/memoryGib|cpuCores|othersUse/u)
          yield* runner.stop
        })
      )
    )
  })

  it.live('names the sandboxes and settings it reads on every heartbeat, so Kitman sends it vm and its room', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const kitman = fakeKitman()
        const sent: (string | null)[] = []

        const recording = fakeFetch((url, init) => {
          const request = new Request(url, init)

          if (request.url.endsWith('/runners/runner-1/heartbeat'))
            sent.push(
              request.headers.get('x-kitman-runner-sandboxes'),
              request.headers.get('x-kitman-runner-settings')?.includes('memoryGib,cpuCores') === true ? 'room' : null
            )

          return kitman.fetch(request)
        })

        yield* storeRunnerCredential
        yield* failureMessage(start(recording))

        expect(sent).toEqual(['host,srt,docker,vm', 'room', 'host,srt,docker,vm', 'room'])
      })
    )
  )
})

describe('kitman runner start updates herdr-core', () => {
  for (const { kind, answer, session } of [
    { kind: 'personal', answer: undefined, session: 'unset' },
    { kind: 'shared', answer: asShared, session: 'kitman-a28bbc963ccacc17' }
  ])
    it.live(
      `a ${kind} Runner runs herdr-core update with HC_SESSION=${session} before it connects, and reports no update_failed when it succeeds`,
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            // A check has an `HC_SESSION` of its own.
            vi.stubEnv('HC_SESSION', undefined)
            yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()))
            const updatedAtConnect: boolean[] = []
            const kitman = fakeKitman(answer)
            yield* stubHerdrCore(home, `echo '{"now":"hc 0.1.15","release":"0.1.15","updated":true}'`)
            yield* storeRunnerCredential
            const core = yield* recordingUpdates(makeFakeHerdrCore(), home, updatedAtConnect)
            const rpc = yield* fakeRunnerRpc(undefined)

            const runner = yield* Effect.forkChild(
              start(kitman.fetch, rpc.open).pipe(onCore(core), Effect.provideService(UpdateHerdrCore, updateHerdrCore))
            )

            yield* rpc.claimed
            yield* Fiber.interrupt(runner)

            expect((yield* readText(`${home}/herdr-core.log`)).split('\n')).toEqual([
              `update --json HC_SESSION=${session}`,
              ''
            ])
            expect(updatedAtConnect[0]).toBe(true)
            const reported = heartbeatProblems(kitman.calls)

            expect(reported.length).toBeGreaterThan(0)
            expect(reported.flat()).toEqual([])
          })
        )
    )

  /** Starts runner-1 on a fake core with the stubbed `herdr-core`; the Problems it reports once it claims. */
  const problemsOnceClaiming = (fetch: typeof globalThis.fetch, calls: readonly Call[], clock: 'live' | 'advancing') =>
    Effect.gen(function* () {
      const rpc = yield* fakeRunnerRpc(undefined)

      const runner = yield* Effect.forkChild(
        start(fetch, rpc.open).pipe(
          onCore(makeFakeHerdrCore()),
          Effect.provideService(UpdateHerdrCore, updateHerdrCore)
        )
      )

      if (clock === 'live') yield* rpc.claimed
      else
        for (let seconds = 0; ; seconds += 1) {
          yield* settle

          if (yield* Effect.isSuccess(Effect.timeout(rpc.claimed, 0))) break

          if (seconds > 600) return yield* Effect.die('the Runner never claimed')
          yield* TestClock.adjust('1 second')
        }

      yield* Fiber.interrupt(runner)

      return heartbeatProblems(calls)
    })

  const offline = { message: 'releases.herdr.dev is unreachable' }

  it.live('keeps claiming on the installed core when herdr-core update exits non-zero, and reports update_failed', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const kitman = fakeKitman()
        yield* stubHerdrCore(home, updateFails(offline))
        yield* storeRunnerCredential

        const [problems] = yield* problemsOnceClaiming(kitman.fetch, kitman.calls, 'live')

        expect(problems).toMatchObject([
          {
            code: 'update_failed',
            message: expect.stringMatching(/herdr-core.*hc 0\.1\.14.*releases\.herdr\.dev is unreachable/),
            fix: expect.stringMatching(/releases\.herdr\.dev.*`kitman runner restart runner-1`/)
          }
        ])
      })
    )
  )

  it.effect(
    'keeps claiming on the installed core when herdr-core update exceeds its bound, and reports update_failed',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const kitman = fakeKitman()
          yield* stubHerdrCore(home, 'exec sleep 600')
          yield* storeRunnerCredential

          const [problems] = yield* problemsOnceClaiming(kitman.fetch, kitman.calls, 'advancing')

          expect(problems).toMatchObject([
            {
              code: 'update_failed',
              message: expect.stringMatching(/herdr-core.*hc 0\.1\.14.*did not finish within 60 seconds/),
              fix: expect.stringMatching(/releases\.herdr\.dev.*`kitman runner restart runner-1`/)
            }
          ])
        })
      )
  )

  it.live('tells a Runner whose herdr-core a package manager installed to update it through that package manager', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const kitman = fakeKitman()
        yield* stubHerdrCore(
          home,
          updateFails({ message: 'this hc came from homebrew', hint: 'brew upgrade herdr-core' })
        )
        yield* storeRunnerCredential

        const [problems] = yield* problemsOnceClaiming(kitman.fetch, kitman.calls, 'live')

        expect(problems).toMatchObject([
          {
            code: 'update_failed',
            message: expect.stringContaining('this hc came from homebrew'),
            fix: expect.stringContaining('package manager')
          }
        ])
        expect(problems).not.toMatchObject([{ fix: expect.stringContaining('releases.herdr.dev') }])
      })
    )
  )
})

const replicaHeartbeatRoute = 'POST /v1/runners/runner-1/replicas/replica-1/heartbeat'

const idleHost = () => ({
  memory: {
    totalBytes: 64 * 1024 * 1024 * 1024,
    availableBytes: 40 * 1024 * 1024 * 1024,
    swapTotalBytes: 0,
    swapFreeBytes: 0
  },
  cpuPsi: { avg10: 0, avg60: 0, avg300: 0 }
})

/** Processes outside the Runner's slice keep all 24 cores busy, and tasks wait for the CPU. */
const cpuContendedByOthers = () => {
  let reads = 0

  return () => {
    const ticks = 24 * 100 * 5 * reads++

    return {
      memory: {
        totalBytes: 64 * 1024 * 1024 * 1024,
        availableBytes: 40 * 1024 * 1024 * 1024,
        swapTotalBytes: 0,
        swapFreeBytes: 0
      },
      cpuPsi: { avg10: 60, avg60: 50, avg300: 20 },
      cpu: { busyTicks: ticks, totalTicks: ticks, runnerUsec: 0 }
    }
  }
}

const Success = Schema.TaggedStruct('Success', { value: Schema.Json })

const Answer = Schema.TaggedStruct('Exit', { requestId: Schema.Union([Schema.String, Schema.Finite]), exit: Success })

type SentRequest = { readonly tag: string; readonly payload: unknown }

/** The Runner's own RPC client over a wire that records each request in `sent` and answers those `answers` names. */
const recordedRunnerRpc = (
  answers: ReadonlyMap<string, JsonValue>,
  sent: SentRequest[]
): (typeof OpenRunnerRpc)['Service'] => {
  const protocol = RpcClient.Protocol.make(respond =>
    Effect.succeed({
      send: (clientId, request) =>
        Effect.suspend(() => {
          if (!Predicate.isTagged(request, 'Request')) return Effect.void

          sent.push({ tag: request.tag, payload: request.payload })
          const value = answers.get(request.tag)

          return value === undefined
            ? Effect.void
            : respond(clientId, Answer.make({ requestId: request.id, exit: Success.make({ value }) }))
        }),
      supportsAck: false,
      supportsTransferables: false,
      codecFor: RpcSerialization.json.codecFor
    })
  )

  return ({ runnerId, bearer }) =>
    makeRunnerRpcClient({ runnerId, bearer, protocol: Layer.effect(RpcClient.Protocol)(protocol) })
}

describe('the git transfers of a Runner that belong to no Work Unit', () => {
  it.effect("asks to fetch for its probe and to push for its cleanup, and never for its connection's credential", () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const origin = `${home}/origin.git`
        const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const git = (...args: string[]) => spawner.string(ChildProcess.make('git', args))

        const author = ['-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test']

        yield* git('init', '--quiet', '--initial-branch', 'main', `${home}/seed`)
        yield* git('-C', `${home}/seed`, ...author, 'commit', '--quiet', '--allow-empty', '-m', 'init')
        yield* git('clone', '--quiet', '--bare', `${home}/seed`, origin)
        yield* git('-C', origin, 'update-ref', ref, 'refs/heads/main')

        const binding = (id: string, teamId: string) => ({
          id,
          workspaceId: 'ws-1',
          teamId,
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: id,
          repositoryUrl: origin,
          defaultTargetBranch: 'main',
          credentialRefs: [],
          status: 'active',
          createdAt: at,
          updatedAt: at
        })

        const runner = {
          ...personalRunner,
          ownership: { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'selected' },
          teamGrantIds: ['team-1']
        }

        const kitman = fakeKitman(route => {
          if (route === 'POST /v1/runners/runner-1/heartbeat') return Response.json(runner)

          return route === 'GET /v1/workspaces/ws-1/repo-bindings'
            ? Response.json({ items: [binding('repo-served', 'team-1'), binding('repo-other-team', 'team-2')] })
            : undefined
        })

        const { id, provider, host, owner, name, repositoryUrl, defaultTargetBranch } = binding(
          'repo-settled',
          'team-1'
        )

        const sent: SentRequest[] = []

        const open = recordedRunnerRpc(
          new Map<string, JsonValue>([
            ['SettledRuns', []],
            ['SettledRunStates', []],
            [
              'SettledCheckpoints',
              [
                {
                  stepAttemptId: 'attempt-1',
                  ref,
                  repoBinding: { id, provider, host, owner, name, repositoryUrl, defaultTargetBranch }
                }
              ]
            ],
            ['ForgetCheckpoints', null],
            ['RepositoryFetchAccess', null],
            ['CheckpointCleanupAccess', null]
          ]),
          sent
        )

        const running = yield* Effect.forkChild(start(kitman.fetch, open))
        const sentTo = (tag: string) => sent.flatMap(call => (call.tag === tag ? [call.payload] : []))

        const probed = () =>
          kitman.calls.some(
            call =>
              call.route === 'POST /v1/runners/runner-1/heartbeat' &&
              JSON.stringify(call.body).includes('"repoBindingId":"repo-served"')
          )

        for (let seconds = 0; seconds < 120 && (sentTo('ForgetCheckpoints').length === 0 || !probed()); seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(running)

        expect(probed()).toBe(true)
        expect(yield* git('-C', origin, 'for-each-ref', 'refs/kitman')).toBe('')
        expect(sentTo('ForgetCheckpoints')[0]).toEqual({ stepAttemptIds: ['attempt-1'] })
        expect(sentTo('RepositoryFetchAccess')).toContainEqual({ repoBindingId: 'repo-served' })
        expect(sentTo('RepositoryFetchAccess')).not.toContainEqual({ repoBindingId: 'repo-other-team' })
        expect(sentTo('CheckpointCleanupAccess')).toContainEqual({ repoBindingId: 'repo-settled' })
        expect(sentTo('CheckpointCleanupAccess')).not.toContainEqual({ repoBindingId: 'repo-served' })
        expect(sentTo('GitCredential')).toEqual([])
      })
    )
  )
})

describe('the active Work Units a replica reports', () => {
  it.effect('leaves out a resolveRevisions Step, which holds none of the capacity reported beside them', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman(withSettings(() => ({ ioConcurrency: 1 })))
        const rpc = yield* fakeRunnerRpc(undefined)
        const cloning = new Set<string>()

        const queued = [
          verification('check', 'compute-1'),
          { ...verification('pin', 'resolve-1'), resolve: { revisions: ['main'] } }
        ]

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: ({ capacitySlot }) =>
              Effect.suspend(() => {
                const index = queued.findIndex(unit => unit.lease.capacitySlot === capacitySlot)
                const [workUnit] = index === -1 ? [] : queued.splice(index, 1)

                return workUnit === undefined ? Effect.never : Effect.succeed({ workUnit })
              }),
            // Both stay in their clone, so both run for the rest of the test.
            forgeAccess: ({ lease }) =>
              Effect.andThen(
                Effect.sync(() => cloning.add(lease.workUnitId)),
                Effect.never
              )
          }))

        const reports = () =>
          kitman.calls.filter(call => call.route === replicaHeartbeatRoute && call.body !== undefined)

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, idleHost))
        )

        for (let seconds = 0; seconds < 60 && cloning.size < 2; seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        const before = reports().length

        for (let seconds = 0; seconds < 60 && reports().length === before; seconds += 1) {
          yield* TestClock.adjust('1 second')
          yield* settle
        }

        yield* Fiber.interrupt(runner)

        expect([...cloning].toSorted()).toEqual(['check', 'pin'])
        expect(reports().length).toBeGreaterThan(before)
        expect(reports().at(-1)?.body).toMatchObject({
          capacity: { ioConcurrency: 1, computeConcurrency: 1 },
          telemetry: { activeWorkUnits: 1 }
        })
      })
    )
  )
})

/** A 24-core host whose tasks wait for the CPU, with the CPU time each cgroup's processes used. */
const contendedHost = () => {
  const cores = 24
  const usedUsec = new Map<string, number>()
  let ticks = 0
  let readings = 0

  const files = new Map([
    ['/proc/stat', () => `cpu  ${ticks} 0 0 0 0 0 0 0 0 0\n`],
    ['/proc/pressure/cpu', () => 'some avg10=42.70 avg60=40.00 avg300=20.00 total=0\n'],
    [
      '/proc/pressure/memory',
      () => 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n'
    ],
    ['/proc/meminfo', () => 'MemTotal: 33554432 kB\nMemAvailable: 16777216 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n'],
    [
      '/proc/self/cgroup',
      () =>
        `0::/user.slice/user-1000.slice/user@1000.service/${runnerSliceName('runner-1')}/kitman-runner-runner-1.service\n`
    ]
  ])

  return {
    /** Keeps every core busy for a second with the processes of `cgroup`. */
    keepBusy: (cgroup: string) => {
      ticks += cores * 100
      usedUsec.set(cgroup, (usedUsec.get(cgroup) ?? 0) + cores * 1_000_000)
    },
    cpuReadings: () => readings,
    read: (file: string) => {
      if (file === '/proc/stat') readings += 1

      const cgroup = /^\/sys\/fs\/cgroup\/(.+)\/cpu\.stat$/u.exec(file)?.[1]

      if (cgroup === undefined) return files.get(file)?.()

      const usage = [...usedUsec]
        .filter(([used]) => used === cgroup || used.startsWith(`${cgroup}/`))
        .reduce((sum, [, usec]) => sum + usec, 0)

      return `usage_usec ${usage}\n`
    }
  }
}

const ReportedCodes = Schema.Struct({ problems: Schema.Array(Schema.Struct({ code: Schema.String })) })

type FakeContainer = {
  readonly id: string
  readonly name: string
  readonly labels: readonly string[]
  readonly cgroupParent: string
}

const flagValues = (args: readonly string[], flag: string) =>
  args.flatMap((arg, index) => (args[index - 1] === flag ? [arg] : []))

/** The cgroup systemd gives a container: a `-` in its slice's name nests that slice in its prefix's. */
const containerCgroup = ({ id, cgroupParent }: FakeContainer) => {
  const parts = cgroupParent.replace(/\.slice$/u, '').split('-')

  return [...parts.map((_, index) => `${parts.slice(0, index + 1).join('-')}.slice`), `docker-${id}.scope`].join('/')
}

/** A root Docker daemon with systemd's cgroup driver, which puts a container in system.slice unless given a parent. */
const fakeRootDocker = () => {
  const containers: FakeContainer[] = []

  const run = (args: readonly string[]) => {
    const container = {
      id: String(containers.length + 1).padStart(64, 'a'),
      name: flagValues(args, '--name')[0] ?? '',
      labels: flagValues(args, '--label'),
      cgroupParent: flagValues(args, '--cgroup-parent')[0] ?? 'system.slice'
    }

    containers.push(container)

    return container
  }

  const ps = (args: readonly string[]) => {
    const wanted = flagValues(args, '--filter').flatMap(filter =>
      filter.startsWith('label=') ? [filter.slice('label='.length)] : []
    )

    const shownId = (id: string) => (args.includes('--no-trunc') ? id : id.slice(0, 12))

    return containers
      .flatMap(({ id, name, labels }) =>
        wanted.every(label => labels.some(each => each === label || each.startsWith(`${label}=`)))
          ? [
              (flagValues(args, '--format')[0] ?? '{{.ID}}')
                .replaceAll('{{.ID}}', () => shownId(id))
                .replaceAll('{{.Names}}', () => name)
            ]
          : []
      )
      .join('\n')
  }

  const inspect = (args: readonly string[]) => {
    const format = flagValues(args, '--format')[0] ?? ''

    if (format.includes('.IPAddress')) return '172.30.0.2'

    return containers
      .flatMap(({ id, name, cgroupParent }) =>
        args.some(arg => arg === name || (arg.length >= 12 && id.startsWith(arg)))
          ? [format.replaceAll('{{.Id}}', () => id).replaceAll('{{.HostConfig.CgroupParent}}', () => cgroupParent)]
          : []
      )
      .join('\n')
  }

  const answer = (args: readonly string[]) => {
    switch (args[0]) {
      case 'run':
        return run(args).id
      case 'ps':
        return ps(args)
      case 'inspect':
        return inspect(args)
      case 'port':
        return '127.0.0.1:49153'
      default:
        return ''
    }
  }

  return {
    containers,
    run,
    answering: Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
      ChildProcessSpawner.make(command =>
        spawner.spawn(
          ChildProcess.isStandardCommand(command) && command.command === 'docker'
            ? ChildProcess.make('printf', ['%s\n', answer(command.args.map(String))])
            : command
        )
      )
    )
  }
}

describe('kitman runner start for a Runner with the role deploy', () => {
  const roleless = () =>
    fakeKitman(route => (route === 'POST /v1/runners/runner-1/heartbeat' ? Response.json(personalRunner) : undefined))

  const deployRunner = () =>
    fakeKitman(route =>
      route === 'POST /v1/runners/runner-1/heartbeat'
        ? Response.json({
            ...personalRunner,
            ownership: { kind: 'workspace', teamAccess: 'all' },
            role: 'deploy',
            settings: { ...defaultSettings, sandbox: 'vm' }
          })
        : undefined
    )

  it.effect('looks only for deploys, on a machine with no sandbox, Harness, KVM or herdr-core', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = deployRunner()
        const rpc = yield* fakeRunnerRpc(undefined)
        const claims: Parameters<RunnerRpcClient['claim']>[0][] = []

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: input =>
              Effect.as(
                Effect.sync(() => claims.push(input)),
                {}
              )
          }))

        const untouched = (what: string) => Effect.die(new Error(`a deploy Runner used ${what}`))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open, () => Effect.succeed(false)).pipe(
            Effect.provideService(UpdateHerdrCore, () => untouched('herdr-core')),
            Effect.provideService(OpenRunnerEngine, () => untouched('the Engine'))
          )
        )

        for (let seconds = 0; seconds < 90; seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(runner)

        expect(claims.length).toBeGreaterThan(0)
        expect(claims.every(claim => claim.deployOnly === true && claim.capacitySlot === 'deploy-1')).toBe(true)
        const beats = kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat').slice(1)
        expect(beats.length).toBeGreaterThan(1)

        for (const beat of beats)
          expect(beat.body).toMatchObject({
            problems: [],
            capabilities: {
              harnesses: [],
              deploy: true,
              command: true,
              deployBesideSlots: true,
              unnamedDeployBesideSlots: true,
              deployUnderMemoryPressure: true,
              deployFromRelease: true,
              deploySecrets: true
            }
          })
      })
    )
  )

  it.live('takes the deploys of macOS projects on a Mac with neither srt nor a Harness', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const { platform } = process
        const setPlatform = (value: string) => Effect.sync(() => Object.defineProperty(process, 'platform', { value }))
        yield* Effect.acquireRelease(setPlatform('darwin'), () => setPlatform(platform))
        const kitman = deployRunner()

        yield* failureMessage(start(kitman.fetch, undefined, () => Effect.succeed(false)))

        expect(
          kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat')[1]?.body
        ).toMatchObject({
          capabilities: { harnesses: [], projectPlatforms: ['macos', 'linux'] }
        })
      })
    )
  )

  const repository = 'https://github.com/acme/platform.git'

  /** The deploy of acme/platform's tag v2, whose script writes `<home>/deployed`; `repository` clones from there. */
  const deployable = (home: string) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const seed = `${home}/seed`
      const origin = `${home}/origin.git`

      const git = (...args: string[]) =>
        spawner.string(
          ChildProcess.make('git', ['-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args])
        )

      yield* makeDir(seed)
      yield* makeDir(`${seed}/.kitman`)
      yield* writeText(`${seed}/.kitman/deploy`, `#!/bin/sh\necho "$1" > "${home}/deployed"\n`, { mode: 0o755 })
      yield* writeText(
        `${seed}/kitman.config.ts`,
        "import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ commands: { deploy: '.kitman/deploy' } })\n"
      )
      yield* git('init', '-b', 'main', seed)
      yield* git('-C', seed, 'add', '--all')
      yield* git('-C', seed, 'commit', '-m', 'main')
      yield* git('-C', seed, 'tag', 'v2')
      yield* git('clone', '--bare', seed, origin)
      yield* writeText(`${home}/gitconfig`, `[url "${origin}"]\n\tinsteadOf = ${repository}\n`)
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv('GIT_CONFIG_GLOBAL', `${home}/gitconfig`)),
        () => Effect.sync(() => vi.unstubAllEnvs())
      )

      return {
        ...verification('deploy', 'deploy-1'),
        resourceClass: 'exclusive',
        repoBinding: {
          id: 'repo-1',
          provider: 'github',
          host: 'github.com',
          owner: 'acme',
          name: 'platform',
          repositoryUrl: repository,
          defaultTargetBranch: 'main'
        },
        revision: 'origin/main',
        checks: [],
        deploy: { tag: 'v2', runsScript: true }
      } satisfies VerificationWorkUnit
    })

  /** Offers each of `offers`' work in turn once the one before is completed; what the Runner completed each with. */
  const outcomesOf = (
    kitman: ReturnType<typeof fakeKitman>,
    offers: readonly Effect.Effect<WorkUnit, Effect.Error<ReturnType<typeof runEffect>>, CliTestServices>[]
  ) =>
    Effect.gen(function* () {
      const rpc = yield* fakeRunnerRpc(undefined)
      const services = yield* Effect.context<CliTestServices>()
      const completions = yield* Queue.unbounded<Parameters<RunnerRpcClient['complete']>[0]>()
      const ready = yield* Queue.unbounded<WorkUnit>()

      const open: (typeof OpenRunnerRpc)['Service'] = () =>
        Effect.map(rpc.open(), client => ({
          ...client,
          holdConstraints: () => Effect.succeed({ added: [] }),
          createRunFile: () =>
            Effect.fail(new RunnerRpcError({ code: 'invalid_request', message: 'keeps no logs', status: 400 })),
          claim: () => Effect.map(Queue.take(ready), workUnit => ({ workUnit })),
          complete: completion => Effect.asVoid(Queue.offer(completions, completion))
        }))

      const runner = yield* Effect.forkChild(start(kitman.fetch, open, () => Effect.succeed(false)))

      const outcomes = yield* Effect.forEach(offers, offer =>
        Effect.gen(function* () {
          yield* Queue.offer(ready, yield* Effect.provide(offer, services))

          return (yield* Queue.take(completions)).outcome
        })
      )

      yield* Fiber.interrupt(runner)

      return outcomes
    })

  const accept = (action: 'accept' | 'revoke', target = 'production', ...allow: readonly string[]) =>
    runEffect(['runner', 'deploys', action, 'github.com/acme/platform', target, ...allow])

  it.live('runs the deploy its machine accepts on its host, though it is shared and has no sandbox', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        yield* accept('accept')

        const [outcome] = yield* outcomesOf(deployRunner(), [Effect.succeed(deploy)])

        expect(outcome).toMatchObject({ evidence: { deployed: { status: 'deployed' } } })
        expect((yield* readText(`${home}/deployed`)).trim()).toBe('v2')
      })
    )
  )

  it.live('runs nothing for a target its machine did not accept, and reports the refusal', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        yield* accept('accept', 'staging')

        const [outcome] = yield* outcomesOf(deployRunner(), [Effect.succeed(deploy)])

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary:
            'This machine does not accept deploys of github.com/acme/platform to production. To accept them, run `kitman runner deploys accept github.com/acme/platform production` on it.'
        })
        expect(yield* exists(`${home}/deployed`)).toBe(false)
      })
    )
  )

  it.live('runs nothing for the accepted target when the work clones from another address', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        yield* accept('accept')

        const elsewhere = {
          ...deploy,
          repoBinding: { ...deploy.repoBinding, repositoryUrl: `${home}/origin.git` }
        }

        const [outcome] = yield* outcomesOf(deployRunner(), [Effect.succeed(elsewhere)])

        expect(outcome).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('but this one clones from another address')
        })
        expect(yield* exists(`${home}/deployed`)).toBe(false)
      })
    )
  )

  it.live('runs nothing for the accepted target with a variable or Secret its machine did not accept', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const { deploy: _script, ...work } = yield* deployable(home)
        yield* accept('accept')

        const setting = (id: string, command: Partial<CommandWork>) => ({
          ...work,
          id,
          lease: { ...work.lease, leaseId: `lease-${id}` },
          command: { run: 'deploy', args: ['v2'], ...command }
        })

        const region = { env: { KITMAN_DEPLOY_TARGET: 'production', REGION: 'eu' } }
        const token = { secrets: ['NPM_TOKEN'], secretValues: { NPM_TOKEN: 'npm-value' } }
        let ranBeforeAccepted = true

        const outcomes = yield* outcomesOf(deployRunner(), [
          Effect.succeed(setting('variable', region)),
          Effect.succeed(setting('secret', token)),
          Effect.gen(function* () {
            ranBeforeAccepted = yield* exists(`${home}/deployed`)
            yield* accept('accept', 'production', '--allow', 'REGION')

            return setting('accepted', region)
          })
        ])

        const refusedWithout = (name: string) => ({
          status: 'failed',
          failureSummary: expect.stringContaining(
            `not with ${name} set. To accept that too, run \`kitman runner deploys accept github.com/acme/platform production --allow ${name}\` on it.`
          )
        })

        expect(outcomes).toMatchObject([
          refusedWithout('REGION'),
          refusedWithout('NPM_TOKEN'),
          { evidence: { commanded: { status: 'exited', exitCode: 0 } } }
        ])
        expect(ranBeforeAccepted).toBe(false)
        expect((yield* readText(`${home}/deployed`)).trim()).toBe('v2')
      })
    )
  )

  it.live('says when it starts that Docker makes its user root, wherever its credential was written', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const rootDocker = Effect.provideService(RootDockerSocket, Effect.succeed('/var/run/docker.sock'))
        const warning = 'can reach the Docker socket /var/run/docker.sock, so it is root on this machine'

        yield* failureMessage(start(fakeKitman().fetch)).pipe(rootDocker)
        expect(yield* loggedErrors).not.toContain(warning)

        yield* failureMessage(start(deployRunner().fetch)).pipe(rootDocker)
        expect(yield* loggedErrors).toContain(warning)
      })
    )
  )

  it.live('refuses an agent Step and a check, also once Kitman no longer says it only deploys', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const agentWork = Effect.succeed(agentStep)
        const refused = { status: 'failed', failureSummary: expect.stringContaining('refused an agent Step') }

        expect(
          yield* outcomesOf(deployRunner(), [agentWork, Effect.succeed(verification('check', 'deploy-1'))])
        ).toMatchObject([
          { ...refused, harnessStarted: false },
          { status: 'failed', failureSummary: expect.stringContaining('a check or command that is no deploy') }
        ])

        expect(yield* outcomesOf(roleless(), [agentWork])).toMatchObject([refused])
        expect(yield* exists(`${home}/deployed`)).toBe(false)
      })
    )
  )

  it.live('asks its machine before each deploy, so accepting and revoking need no restart', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const deploy = yield* deployable(home)
        const next = (id: string) => ({ ...deploy, id, lease: { ...deploy.lease, leaseId: `lease-${id}` } })

        const outcomes = yield* outcomesOf(deployRunner(), [
          Effect.succeed(next('one')),
          Effect.as(accept('accept'), next('two')),
          Effect.as(accept('revoke'), next('three'))
        ])

        expect(outcomes).toMatchObject([
          { status: 'failed' },
          { evidence: { deployed: { status: 'deployed' } } },
          { status: 'failed' }
        ])
      })
    )
  )

  it.live('reports the deploys its machine accepts, and no sandbox', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        yield* accept('accept')
        const kitman = deployRunner()

        yield* failureMessage(start(kitman.fetch))

        expect(
          kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat')[1]?.body
        ).toMatchObject({
          capabilities: {
            acceptedDeploys: [{ host: 'github.com', path: 'acme/platform', target: 'production' }],
            sandboxBackends: []
          }
        })
      })
    )
  )
})

describe('kitman runner start under host memory pressure', () => {
  it.effect('claims a waiting deploy to a target that names it, and nothing else until memory recovers', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        const waiting = new Set(['deploy-1', 'unnamed-deploy-1', 'io-1', 'compute-1'])
        const claimed: string[] = []
        let availableGib = 2

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: ({ capacitySlot }) =>
              Effect.suspend(() => {
                if (waiting.delete(capacitySlot)) claimed.push(capacitySlot)

                return Effect.never
              })
          }))

        const pressured = () => ({
          ...idleHost(),
          memory: { ...idleHost().memory, availableBytes: availableGib * 1024 ** 3 }
        })

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, pressured))
        )

        const advance = (seconds: number, until: () => boolean = () => false) =>
          Effect.gen(function* () {
            for (let second = 0; second < seconds && !until(); second += 1) {
              yield* settle
              yield* TestClock.adjust('1 second')
            }
          })

        yield* advance(60, () => claimed.length > 0)
        yield* advance(30)

        const underPressure = [...claimed]
        const beats = kitman.calls.filter(call => call.route === replicaHeartbeatRoute)

        availableGib = 40
        yield* advance(90, () => waiting.size === 0)
        yield* Fiber.interrupt(runner)

        expect(underPressure).toEqual(['deploy-1'])
        // Kitman holds everything else back from a replica that says so.
        expect(beats.at(-1)?.body).toMatchObject({ healthStatus: 'degraded', drainState: 'draining' })
        expect(claimed.toSorted()).toEqual(['compute-1', 'deploy-1', 'io-1', 'unnamed-deploy-1'])
      })
    )
  )
})

describe('kitman runner start under host CPU pressure', () => {
  it.effect('claims resolveRevisions Steps beside its slots while other processes contend for the host CPU', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        const claims: Parameters<RunnerRpcClient['claim']>[0][] = []

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: input =>
              Effect.andThen(
                Effect.sync(() => claims.push(input)),
                Effect.never
              )
          }))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, cpuContendedByOthers()))
        )

        const resolving = () => claims.filter(claim => claim.resolveOnly === true)

        for (let seconds = 0; seconds < 60 && (claims.length < 5 || resolving().length === 0); seconds += 1) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(runner)

        expect(resolving()).toMatchObject([{ capacitySlot: 'resolve-1' }])
        expect(claims.flatMap(claim => (claim.resolveOnly === true ? [] : [claim.capacitySlot])).toSorted()).toEqual([
          'compute-1',
          'deploy-1',
          'io-1',
          'unnamed-deploy-1'
        ])
      })
    )
  )

  it.effect('still claims a new agent Step while other processes contend for the host CPU', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        let claim: Parameters<RunnerRpcClient['claim']>[0] | undefined

        const open: (typeof OpenRunnerRpc)['Service'] = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            claim: input =>
              Effect.andThen(
                Effect.sync(() => {
                  if (input.pool === 'io' && input.resolveOnly !== true) claim ??= input
                }),
                Effect.never
              )
          }))

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, open).pipe(Effect.provideService(RunnerHostPressureReader, cpuContendedByOthers()))
        )

        // The replica's heartbeats after the one it starts with, which reports it healthy before it reads the host.
        const replicaHeartbeats = () =>
          kitman.calls.filter(call => call.route === replicaHeartbeatRoute && call.body).slice(1)

        const reportsContention = () =>
          kitman.calls.some(
            call =>
              call.route === 'POST /v1/runners/runner-1/heartbeat' &&
              JSON.stringify(call.body).includes('"code":"host_overloaded"')
          )

        for (
          let seconds = 0;
          seconds < 60 && (claim === undefined || replicaHeartbeats().length === 0 || !reportsContention());
          seconds += 1
        ) {
          yield* settle
          yield* TestClock.adjust('1 second')
        }

        yield* Fiber.interrupt(runner)

        expect(claim).toBeDefined()
        expect(claim?.heldOnly).toBeUndefined()

        // Kitman offers a degraded or draining replica no Verification: a contended CPU leaves it healthy and accepting.
        expect(replicaHeartbeats()[0]?.body).toMatchObject({ healthStatus: 'healthy', drainState: 'accepting' })
        expect(kitman.calls.filter(call => call.route === 'POST /v1/runners/runner-1/heartbeat')).toContainEqual(
          expect.objectContaining({
            body: expect.objectContaining({
              problems: expect.arrayContaining([
                expect.objectContaining({
                  code: 'host_overloaded',
                  reading: 'other processes use 100% of the host CPU, CPU PSI some=60.0%'
                })
              ])
            })
          })
        )
      })
    )
  )

  it.effect('holds back checks for CPU other processes use, not for one Docker-backed check at full CPU', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const host = contendedHost()
        const docker = fakeRootDocker()

        yield* writeText(`${home}/cgroup`, host.read('/proc/self/cgroup') ?? '')
        yield* storeRunnerCredential
        const kitman = fakeKitman()
        const rpc = yield* fakeRunnerRpc(undefined)
        const placed = yield* Deferred.make<RunnerContainers>()

        const runner = yield* Effect.forkChild(
          start(kitman.fetch, rpc.open).pipe(
            Effect.provideService(RunnerHostPressureReader, runnerId =>
              readHostPressureSample({ platform: 'linux', read: host.read, runnerId })
            ),
            Effect.provideService(RunnerProcCgroupFile, `${home}/cgroup`),
            Effect.provideService(RunnerMachine, Effect.succeed(scopedMachine())),
            Effect.provideService(RunnerDockerDaemon, {
              kind: 'daemon',
              daemon: { cgroupDriver: 'systemd', cgroupVersion: '2', rootless: false, name: hostname() },
              socket: '/run/docker.sock',
              socketOwner: 0
            }),
            Effect.provideService(RunnerStepContainers, placement =>
              Effect.as(Deferred.succeed(placed, placement), {
                environment: () => Effect.succeed({}),
                checkEnvironment: () => Effect.succeed({}),
                remove: () => Effect.succeed(true)
              })
            ),
            docker.answering
          )
        )

        const { cgroupParent } = yield* Deferred.await(placed)

        const check = yield* dockerCheckDaemon({
          runnerId: 'runner-1',
          replicaId: 'replica-1',
          image: 'docker:dind-rootless',
          registryImage: 'registry:3',
          cgroupParent
        })({ id: 'check-1', network: 'open' }).pipe(docker.answering)

        const checkContainer = docker.containers.find(({ name }) => name === check.container)
        const othersContainer = docker.run(['run', '--name', 'someone-elses'])

        const heartbeatProblems = () =>
          kitman.calls.flatMap(({ route, body }) =>
            route === 'POST /v1/runners/runner-1/heartbeat'
              ? Option.toArray(Schema.decodeUnknownOption(ReportedCodes)(body)).map(({ problems }) =>
                  problems.map(({ code }) => code)
                )
              : []
          )

        const holdsBackChecksFor = (container: FakeContainer) =>
          Effect.gen(function* () {
            const readingsBefore = host.cpuReadings()
            let heartbeatsBefore: number | undefined

            for (let seconds = 0; seconds < 600; seconds += 1) {
              yield* settle
              const heartbeats = heartbeatProblems()

              // The first interval between readings may hold CPU time from before; the next ones are all `container`'s.
              if (host.cpuReadings() >= readingsBefore + 3) heartbeatsBefore ??= heartbeats.length

              // The first heartbeat after them may have been under way already.
              if (heartbeatsBefore !== undefined && heartbeats.length >= heartbeatsBefore + 2)
                return heartbeats.at(-1)?.includes('host_overloaded')

              host.keepBusy(containerCgroup(container))
              yield* TestClock.adjust('1 second')
            }

            return 'no heartbeat after its readings'
          })

        const heldBack = {
          forItsOwnCheck: checkContainer === undefined ? 'no container' : yield* holdsBackChecksFor(checkContainer),
          forOtherProcesses: yield* holdsBackChecksFor(othersContainer)
        }

        yield* Fiber.interrupt(runner)

        expect(heldBack).toEqual({ forItsOwnCheck: false, forOtherProcesses: true })
      })
    )
  )
})

describe('kitman runner start without HOME', () => {
  it.live('starts with KITMAN_HOME and XDG_CONFIG_HOME alone', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* storeRunnerCredential
        const rpc = yield* fakeRunnerRpc(undefined)
        const opened = yield* Deferred.make<void>()

        const runner = yield* Effect.forkChild(
          start(fakeKitman().fetch, () => Effect.andThen(Deferred.succeed(opened, undefined), rpc.open())).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(ServiceManager, fakeServiceManager('linux').manager),
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnvRecord({ XDG_CONFIG_HOME: home, KITMAN_HOME: `${home}/.kitman` })
            )
          )
        )

        yield* Effect.raceFirst(Deferred.await(opened), Fiber.join(runner)).pipe(Effect.timeout('20 seconds'))
        yield* Fiber.interrupt(runner)
        expect(yield* Deferred.isDone(opened)).toBe(true)
      })
    )
  )
})

describe.skipIf(!unixSocketsAllowed)('kitman runner start with an installed Engine', () => {
  it.live('measures the Environments of its installed Engine, whoever made them, and sends Kitman each size', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const engine = `${home}/.kitman/runner/data/engines/runner-1`
        yield* storeRunnerCredential
        yield* makeDir(`${home}/.config/systemd/user`, { recursive: true })
        yield* makeDir(engine, { recursive: true })
        yield* writeText(
          `${home}/.config/systemd/user/kitman-engine-runner-1.service`,
          `[Service]\nWorkingDirectory=${engine}\n`
        )

        const machine = {
          name: 'env-1',
          state: 'running',
          labels: {
            'kitman.runner': 'runner-1',
            'kitman.kind': 'agent',
            'kitman.run': 'run-1',
            'kitman.work-unit': 'unit-1'
          }
        }

        let machines = [machine]

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            createServer(({ url = '' }, response) => {
              response.setHeader('content-type', 'application/json')
              response.end(
                encodeJsonStringSync(
                  url.endsWith('/metrics')
                    ? { state: 'running', cpuMillis: 40, memoryMb: 321 }
                    : url.endsWith('/machines')
                      ? { machines }
                      : machine
                )
              )
            }).listen(`${engine}/engine.sock`)
          ),
          server => Effect.sync(() => server.close())
        )

        const rpc = yield* fakeRunnerRpc(undefined)
        const taken = yield* Deferred.make<Parameters<RunnerRpcClient['reportSizes']>[0]>()

        const taking = () =>
          Effect.map(rpc.open(), client => ({
            ...client,
            reportSizes: (input: Parameters<RunnerRpcClient['reportSizes']>[0]) =>
              Effect.asVoid(Deferred.succeed(taken, input))
          }))

        const runner = yield* Effect.forkChild(
          start(fakeKitman().fetch, taking).pipe(
            onCore(makeFakeHerdrCore()),
            Effect.provideService(ServiceManager, fakeServiceManager('linux').manager)
          )
        )

        const kept = readText(`${home}/.kitman/runner/data/sizes/runner-1.json`).pipe(Effect.orElseSucceed(() => ''))

        const sizes = yield* kept.pipe(
          Effect.repeat({
            until: text => text.includes('"peakMemoryMib":321'),
            schedule: Schedule.spaced('100 millis'),
            times: 400
          })
        )

        machines = []

        const sent = yield* Effect.raceFirst(Deferred.await(taken), Fiber.join(runner)).pipe(
          Effect.timeout('20 seconds')
        )

        yield* Fiber.interrupt(runner)

        expect(sizes).toContain('"environment":"env-1"')
        expect(sizes).toContain('"peakMemoryMib":321')
        expect(sent).toMatchObject({
          sizes: [{ environment: 'env-1', workUnitId: 'unit-1', work: { kind: 'agent' }, peakMemoryMib: 321 }]
        })
      })
    )
  )
})
