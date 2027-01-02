import { describe, expect, it } from '@effect/vitest'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { EngineRelease, pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import { makeInMemoryEngine } from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Schedule from 'effect/Schedule'
import { runEffect, RunnerKvmDevice } from './commands'
import { archiveOf, archiveServer, engineProgram, sha256 } from './fake-engine-release.test-support'
import { apiUrl, fakeKitman, refusedKvm, steps } from './pairing.test-support'
import { restartDelay, unitService } from './pod-services'
import { egressUnit } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import { RunnerPodPace, RunnerPodProgram } from './runner-pod'
import { RunnerDrainedExitCode } from './runner-update'
import {
  cliTest,
  type CliTestServices,
  exists,
  failureMessage,
  fakeFetch,
  jsonBody,
  logged,
  loggedErrorLines,
  loggedErrors,
  makeDir,
  readJsonFile,
  readText,
  withFetch,
  writeText
} from './test-support'

/** Kitman refusing a pairing code. */
const refusal = (status: number, code: string) => () =>
  Response.json({ error: { code, message: `${code} from Kitman` } }, { status })

/** A pod on the volume `home`, whose Kitman gives `answers` to the codes they name. */
const podOn = (
  home: string,
  options: {
    readonly answers?: Readonly<Record<string, () => Response | undefined>>
    readonly kvm?: () => KvmAccess
    /** How the first check exits. */
    readonly check?: () => number
    readonly pace?: typeof RunnerPodPace.Service
  } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const api = fakeKitman(['kp_runner_ok', 'kp_person'])
    const sent: string[] = []
    const archive = yield* archiveOf(`${home}/release`, pinnedEngine.version, engineProgram(pinnedEngine.version))
    const server = yield* archiveServer(archive)
    const pinned = { url: server.url, sha256: sha256(archive) }

    const memory = makeInMemoryEngine({
      run: ({ command, print }) =>
        command.at(-1) === 'check.sh'
          ? Effect.as(print('the total is wrong'), { exitCode: options.check?.() ?? 0 })
          : Effect.succeed({ exitCode: 0 })
    })

    const engine = yield* Effect.provide(Effect.service(Engine), memory.layer)
    const download = yield* FetchHttpClient.Fetch

    const fetch = fakeFetch((url, init) => {
      if (url.startsWith(server.url)) return download(url, init)

      if (new URL(url).pathname === '/v1/pairing-codes/redeem') {
        const asked = jsonBody(init)?.code
        const code = RuntimeType.isString(asked) ? asked : ''
        sent.push(code)
        const answer = options.answers?.[code]?.()

        if (answer !== undefined) return answer
      }

      return api.fetch(url, init)
    })

    // A Runner that is ready at once, and runs until it is told to stop.
    const runner = `${home}/runner`

    yield* writeText(runner, '#!/bin/sh\nprintf %s $$ >"$KITMAN_RUNNER_READY_FILE"\nexec sleep 600\n', { mode: 0o755 })
    yield* makeDir(`${home}/codes`, { recursive: true })

    /** Runs the pod until the test ends or it is interrupted. */
    const start = Effect.forkScoped(
      runEffect(['runner', 'pod', '--api-url', apiUrl]).pipe(
        withFetch(fetch),
        Effect.provideService(
          RunnerPodPace,
          options.pace ?? { code: '50 millis', setUp: '50 millis', readiness: '50 millis' }
        ),
        Effect.provideService(RunnerPodProgram, Effect.succeed([runner])),
        Effect.provideService(EngineRelease, {
          version: pinnedEngine.version,
          archives: { x64: pinned, arm64: pinned }
        }),
        Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
        Effect.provideService(EnvironmentImageRelease, `registry.test/environment@sha256:${'0'.repeat(64)}`),
        Effect.provideService(
          RunnerKvmDevice,
          Effect.succeed({ open: Effect.sync((): KvmAccess => options.kvm?.() ?? { kind: 'open' }) })
        )
      )
    )

    return {
      api,
      memory,
      sent,
      runner,
      start,
      store: (code: string) => writeText(`${home}/codes/0`, `${code}\n`),
      withdraw: fs.remove(`${home}/codes/0`, { force: true }),
      isReady: exists(`${home}/state/ready`),
      isDrained: exists(`${home}/state/drained`),
      runnerPid: readText(`${home}/state/runner-ready`)
    }
  })

const podTest = <A, E>(body: (home: string) => Effect.Effect<A, E, CliTestServices>, name = 'kitman-runner-0') =>
  cliTest(home =>
    body(home).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({
          HOME: home,
          XDG_CONFIG_HOME: home,
          PATH: '/usr/bin:/bin',
          KITMAN_POD_NAME: name,
          KITMAN_PAIRING_CODES_DIR: `${home}/codes`,
          KITMAN_POD_STATE_DIR: `${home}/state`
        })
      )
    )
  )

const until = <E, R>(holds: Effect.Effect<boolean, E, R>) =>
  holds.pipe(
    Effect.filterOrFail(held => held),
    Effect.retry(Schedule.spaced('50 millis')),
    Effect.timeout('45 seconds')
  )

const untilSaid = (text: string) => until(Effect.map(loggedErrors, errors => errors.includes(text)))

/** The process whose command line has `text`. */
const processOf = (text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const pids = (yield* fs.readDirectory('/proc')).filter(name => /^\d+$/u.test(name) && name !== String(process.pid))

    const found = yield* Effect.filter(pids, pid =>
      Effect.map(
        fs.readFileString(`/proc/${pid}/cmdline`).pipe(Effect.orElseSucceed(() => '')),
        command => command.includes(text) && !command.startsWith('/bin/sh')
      )
    )

    return found[0]
  })

const isOther = (pid: string | undefined, before: string | undefined) => pid !== undefined && pid !== before

describe.skipIf(!unixSocketsAllowed || process.platform !== 'linux')('kitman runner pod', { timeout: 90_000 }, () => {
  it.live('joins with the code under its ordinal, runs a first check and is ready once its three programs are', () =>
    podTest(home =>
      Effect.gen(function* () {
        const pod = yield* podOn(home)
        yield* pod.store('kp_runner_ok')
        yield* pod.start
        yield* until(pod.isReady)

        expect(pod.sent).toEqual(['kp_runner_ok'])
        expect(pod.api.settings.get('runner-7')).toEqual({ sandbox: 'vm' })
        expect(pod.memory.ran.map(({ command }) => command).at(-1)).toEqual(['sh', 'check.sh'])
        yield* until(Effect.sync(() => steps(pod.api).at(-1) === 'ready'))
        expect(steps(pod.api)).toEqual(['checking_machine', 'installing', 'first_check', 'ready'])
        expect(yield* logged).toMatch(/First check: passed in \d+\.\d s/u)
        expect(yield* readJsonFile(`${home}/kitman/runner-pod.json`)).toMatchObject({ apiUrl, runnerId: 'runner-7' })
      })
    )
  )

  it.live('is the same Runner after its pod is replaced, and reads no code again', () =>
    podTest(home =>
      Effect.gen(function* () {
        const pod = yield* podOn(home)
        yield* pod.store('kp_runner_ok')
        const first = yield* pod.start
        yield* until(pod.isReady)
        const before = yield* pod.runnerPid
        yield* Fiber.interrupt(first)
        expect(yield* processOf(`${home}/.kitman/runner/data/engines`)).toBeUndefined()

        yield* pod.store('kp_runner_other')
        const checks = pod.memory.ran.length
        yield* pod.start
        yield* until(Effect.map(pod.runnerPid.pipe(Effect.orElseSucceed(() => before)), pid => pid !== before))
        yield* until(pod.isReady)

        expect(pod.sent).toEqual(['kp_runner_ok'])
        expect(pod.memory.ran).toHaveLength(checks)
      })
    )
  )

  it.live.each([
    { why: 'was already used', refused: refusal(410, 'pairing_code_redeemed') },
    { why: 'has ended', refused: refusal(410, 'pairing_code_expired') },
    { why: 'is not one this Kitman knows', refused: refusal(404, 'pairing_code_unknown') }
  ])('waits with a code that $why, sends it once, and joins when a fresh one is stored', ({ why, refused }) =>
    podTest(home =>
      Effect.gen(function* () {
        const pod = yield* podOn(home, { answers: { kp_bad: refused } })
        yield* pod.store('kp_bad')
        const first = yield* pod.start
        yield* untilSaid(`The pairing code under 0 ${why}`)
        yield* Effect.sleep('300 millis')

        expect(pod.sent).toEqual(['kp_bad'])
        expect(yield* pod.isReady).toBe(false)
        expect(yield* loggedErrorLines).toHaveLength(1)
        expect(yield* loggedErrors).toContain('Make a pairing code for a new shared Runner on the Runners page')

        // Its next process neither sends it again nor forgets why.
        yield* Fiber.interrupt(first)
        yield* pod.start
        yield* until(Effect.map(loggedErrorLines, lines => lines.length === 2))
        expect((yield* loggedErrorLines)[1]).toBe((yield* loggedErrorLines)[0])
        expect(pod.sent).toEqual(['kp_bad'])

        yield* pod.store('kp_runner_ok')
        yield* until(pod.isReady)
        expect(pod.sent).toEqual(['kp_bad', 'kp_runner_ok'])
      })
    )
  )

  it.live('says so while there is no code under its ordinal, and joins once there is', () =>
    podTest(home =>
      Effect.gen(function* () {
        const pod = yield* podOn(home)
        yield* pod.start
        yield* untilSaid('There is no pairing code under 0 in the Secret')
        expect(pod.sent).toEqual([])
        expect(yield* pod.isReady).toBe(false)
        yield* pod.store('kp_runner_ok')
        yield* until(pod.isReady)
      })
    )
  )

  it.live('sends a code again after an answer that does not refuse it', () =>
    podTest(home =>
      Effect.gen(function* () {
        const answers = [refusal(503, 'unavailable'), refusal(429, 'rate_limited'), refusal(404, 'not_found')]
        const pod = yield* podOn(home, { answers: { kp_runner_ok: () => answers.shift()?.() } })
        yield* pod.store('kp_runner_ok')
        yield* pod.start
        yield* until(pod.isReady)
        expect(pod.sent).toHaveLength(4)
        expect(yield* loggedErrors).toContain('tries again by itself')
      })
    )
  )

  it.live('keeps no login of a code that signs a person in', () =>
    podTest(home =>
      Effect.gen(function* () {
        const pod = yield* podOn(home)
        yield* pod.store('kp_person')
        yield* pod.start
        yield* untilSaid('signs a person in on their own machine')
        expect(yield* exists(`${home}/kitman/auth.json`)).toBe(false)
        expect(yield* exists(`${home}/kitman/runner-pod.json`)).toBe(false)
      })
    )
  )

  it.live('spends no code while it cannot open the KVM device, and says what gives a pod the device', () =>
    podTest(home =>
      Effect.gen(function* () {
        let kvm: KvmAccess = refusedKvm
        const pod = yield* podOn(home, { kvm: () => kvm })
        yield* pod.store('kp_runner_ok')
        yield* pod.start
        yield* untilSaid('device plug-in')
        expect(yield* loggedErrors).not.toContain('udev rule')
        expect(pod.sent).toEqual([])
        kvm = { kind: 'open' }
        yield* until(pod.isReady)
      })
    )
  )

  it.live('takes another code at once while it waits to try one again', () =>
    podTest(home =>
      Effect.gen(function* () {
        const pod = yield* podOn(home, {
          answers: { kp_unanswered: refusal(503, 'unavailable') },
          pace: { code: '50 millis', setUp: '1 hour', readiness: '50 millis' }
        })

        yield* pod.store('kp_unanswered')
        yield* pod.start
        yield* untilSaid('unavailable from Kitman')
        yield* pod.store('kp_runner_ok')
        yield* until(pod.isReady)
        expect(pod.sent).toEqual(['kp_unanswered', 'kp_runner_ok'])
      })
    )
  )

  it.live('is not ready until its first check passes, which it tries again', () =>
    podTest(home =>
      Effect.gen(function* () {
        let exitCode = 1
        const pod = yield* podOn(home, { check: () => exitCode })
        yield* pod.store('kp_runner_ok')
        yield* pod.start
        yield* untilSaid('the total is wrong')
        expect(yield* pod.isReady).toBe(false)
        expect(pod.api.reports.at(-1)).toMatchObject({ step: expect.stringMatching(/failed|first_check/u) })
        exitCode = 0
        yield* until(pod.isReady)
        expect(pod.sent).toEqual(['kp_runner_ok'])
      })
    )
  )

  it.live('starts Egress alone again when it ends, and is not ready meanwhile', () =>
    podTest(home =>
      Effect.gen(function* () {
        const pod = yield* podOn(home)
        yield* pod.store('kp_runner_ok')
        yield* pod.start
        yield* until(pod.isReady)
        const runner = yield* pod.runnerPid
        const engine = yield* processOf(`unix://${home}/.kitman/runner/data/engines`)
        const egress = yield* processOf(`${home}/.kitman/runner/data/egress`)
        expect(engine).toBeDefined()
        process.kill(Number(egress), 'SIGKILL')

        yield* until(Effect.map(processOf(`${home}/.kitman/runner/data/egress`), pid => isOther(pid, egress)))
        yield* until(Effect.map(logged, output => output.includes('is not ready')))
        yield* until(pod.isReady)
        expect(yield* pod.runnerPid).toBe(runner)
        expect(yield* processOf(`unix://${home}/.kitman/runner/data/engines`)).toBe(engine)
      })
    )
  )

  it.live(
    'ends cleanly without restarting its Runner when it exits drained, and refuses to start again on that pod',
    () =>
      podTest(home =>
        Effect.gen(function* () {
          const pod = yield* podOn(home)
          const trigger = `${home}/drain-now`
          yield* writeText(
            pod.runner,
            `#!/bin/sh\nprintf %s $$ >"$KITMAN_RUNNER_READY_FILE"\nwhile [ ! -f "${trigger}" ]; do sleep 0.05; done\nexit ${RunnerDrainedExitCode}\n`,
            { mode: 0o755 }
          )

          yield* pod.store('kp_runner_ok')
          const first = yield* pod.start
          yield* until(pod.isReady)
          const engine = yield* processOf(`unix://${home}/.kitman/runner/data/engines`)
          expect(engine).toBeDefined()

          yield* writeText(trigger, '')
          yield* Fiber.join(first).pipe(Effect.timeout('45 seconds'))

          expect(yield* pod.isDrained).toBe(true)
          expect(yield* pod.isReady).toBe(false)
          expect(yield* processOf(`unix://${home}/.kitman/runner/data/engines`)).toBeUndefined()
          expect(yield* logged).toContain('drained and stopped')

          // A container restart inside the same pod sees the drained marker and stops without starting its Runner again.
          const second = yield* pod.start
          yield* Fiber.join(second).pipe(Effect.timeout('15 seconds'))
          expect(yield* pod.isReady).toBe(false)
          expect(yield* processOf(`unix://${home}/.kitman/runner/data/engines`)).toBeUndefined()
        })
      )
  )

  it.live('refuses to run outside a StatefulSet, whose pods have an ordinal', () =>
    podTest(
      home =>
        Effect.flatMap(podOn(home), pod =>
          Effect.gen(function* () {
            expect(yield* failureMessage(Effect.flatMap(pod.start, Fiber.join))).toContain('a pod of a StatefulSet')
          })
        ),
      'runner'
    )
  )
})

describe('a service of a pod', () => {
  it('runs what its systemd unit does, as written there', () => {
    expect(
      unitService(
        egressUnit({
          runnerId: 'runner-7',
          files: egressFilesIn('/home/a b/100%'),
          program: ['/v/k$1', 'x"y'],
          port: 20_100
        }),
        { HOME: '/home' }
      )
    ).toMatchObject({
      command: [
        '/v/k$1',
        'x"y',
        'egress',
        'serve',
        '--runner',
        'runner-7',
        '--port',
        '20100',
        '--directory',
        '/home/a b/100%'
      ],
      directory: '/home/a b/100%',
      umask: '0077',
      environment: { HOME: '/home' }
    })
  })

  it('stays away longer each time it ends at once, up to its longest', () => {
    const service = unitService(
      '[Service]\nExecStart=/x\nWorkingDirectory=/\nRestartSec=5\nRestartMaxDelaySec=300\n',
      {}
    )

    expect(service).toBeDefined()

    if (service === undefined) return
    expect([0, 1, 2, 6, 500].map(ends => Duration.toSeconds(restartDelay(service, ends)))).toEqual([
      5, 10, 20, 300, 300
    ])
  })
})
