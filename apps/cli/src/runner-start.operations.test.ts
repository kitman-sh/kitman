import { describe, expect, it, vi } from '@effect/vitest'
import { HerdrCore, type HerdrCoreValue, updateHerdrCore } from '@kitman/agent-runtime/herdr-core-connection'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { makeRunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import {
  ContainerMarkers,
  OpenRunnerRpc,
  RunnerHostPressureReader,
  RunnerKvmDevice,
  RunnerMachineSizeReader,
  RunnerSupervision,
  runEffect,
  SandboxHostProbe
} from './commands'
import { UpdateHerdrCore } from './runner-startup'
import { CliError } from './errors'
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
  onCore,
  type FakeCore,
  asShared,
  verification,
  fakeRunnerRpc,
  heartbeatProblems
} from './runner-start.test-support'
import { cliTest, failureMessage, fakeFetch, makeDir, readText, withFetch, writeText } from './test-support'
import { idleHost, replicaHeartbeatRoute } from './runner-start.operations.test-support'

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
