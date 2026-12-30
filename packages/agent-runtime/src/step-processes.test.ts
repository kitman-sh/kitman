import { describe, expect, it, vi } from '@effect/vitest'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads which cgroup a real process is in
import { readFileSync } from 'node:fs'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'
import { optionalEnv } from './env'
import { cpuWeight, verificationBudget } from './resource-budget'
import { runnerSliceName } from './runner-slice'
import type { StepContainers } from './step-containers'
import { processAlive, startDetachedGrandchild, stopProcess } from './detached-process.test-support'
import {
  makeStepProcesses,
  psProcessTable,
  scanProcMarked,
  stepProcessEnvironment,
  stepProcessesUncontained,
  systemdScopes,
  systemdScopesWithin,
  systemProcessTable,
  workUnitProcessEnvironment,
  type ProcessTable,
  type ProcFiles,
  type StartedProcess,
  type StepProcess
} from './step-processes'
import { runLocalChecks } from './verification-executor'

/** A process table whose processes carry `env`; those in `stubborn` outlive every signal. */
const fakeTable = (
  processes: readonly (StepProcess & { readonly env: Record<string, string>; readonly startedAt?: number })[],
  stubborn: number[]
) => {
  const running = new Map(processes.map(entry => [entry.pid, entry]))
  const signals: string[] = []

  const table: ProcessTable = {
    marked: ({ name, value }) =>
      Effect.sync(() =>
        [...running.values()].flatMap(({ pid, command, env }) =>
          (env[name] ?? '').split(':').includes(value) ? [{ pid, command }] : []
        )
      ),
    signal: (pid, signal) =>
      Effect.sync(() => {
        signals.push(`${pid} ${signal}`)

        if (!stubborn.includes(pid)) running.delete(pid)
      }),
    alive: pid => Effect.sync(() => running.has(pid)),
    startTimes: pids =>
      Effect.sync(
        () =>
          new Map(
            pids.flatMap(pid => {
              const startedAt = running.get(pid)?.startedAt

              return startedAt === undefined ? [] : [[pid, startedAt] as const]
            })
          )
      )
  }

  return {
    table,
    signals,
    exit: (pid: number) => running.delete(pid),
    replace: (entry: StepProcess & { readonly env: Record<string, string>; readonly startedAt?: number }) =>
      running.set(entry.pid, entry)
  }
}

const mib = 1024 * 1024

const systemdScopesRun =
  process.platform === 'linux' &&
  (await Effect.runPromise(
    runCommand('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', 'true']).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.provide(BunServices.layer)
    )
  ))

/** A desktop shows its user an "Out of memory" notice for each process the kernel ends, so tests of that run on GitHub. */
const onGitHub = await Effect.runPromise(Config.Boolean('GITHUB_ACTIONS').pipe(Config.withDefault(false)))

if (!onGitHub)
  process.stderr.write('Not run: the tests in which the kernel ends a process for memory. GitHub runs them.\n')

// A detached `sleep 300` with an empty environment, which no marker can find; its pid.
const startsBareSleep =
  "const c = require('node:child_process').spawn('/bin/sh', ['-c', 'exec sleep 300'], { detached: true, stdio: 'ignore', env: {} }); c.unref(); console.log(c.pid)"

const escapeRegExp = (text: string) => text.replaceAll(/[\\^$.*+?()[\]{}|]/gu, '\\$&')

const options = { termGraceMs: 20, killGraceMs: 20, pollMs: 5 }

/** Waits for `holds`; the test's own time limit ends what never does. */
const until = (holds: () => boolean) =>
  Effect.gen(function* () {
    while (!holds()) yield* Effect.sleep(1)
  })

const decodePid = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ pid: Schema.Finite })))

const decodeAddress = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ address: Schema.String })))

const herdrCoreRuns =
  systemdScopesRun &&
  (await Effect.runPromise(
    runCommand('herdr-core', ['--version']).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.provide(BunServices.layer)
    )
  ))

/**
 * A `/proc` whose files of a process are those of its last look, one look at its environment after the other. An
 * `undefined` environment is refused.
 */
const fakeProc = (
  processes: Readonly<
    Record<
      string,
      readonly { readonly environ: string | undefined; readonly cmdline: string; readonly startCode: number }[]
    >
  >,
  stat = 'S 1 1 1 0 -1 4194304'
) => {
  const looks = new Map<string, number>()

  const files: ProcFiles = {
    entries: () => ['self', ...Object.keys(processes)],
    read: path => {
      const [pid = '', file] = path.split('/').slice(2)
      const shown = processes[pid] ?? []

      if (file === 'environ') looks.set(pid, (looks.get(pid) ?? 0) + 1)
      const look = shown[Math.min(looks.get(pid) ?? 1, shown.length) - 1]

      if (file === 'stat') {
        const fieldsBetween = '0 '.repeat(16)

        return new TextEncoder().encode(`${pid} (a (name) of its own) ${stat} ${fieldsBetween}${look?.startCode} 0`)
      }

      const text = file === 'environ' ? look?.environ : look?.cmdline

      return text === undefined ? undefined : new TextEncoder().encode(text)
    }
  }

  return { files, looks }
}

describe('Looking for processes in /proc', () => {
  const marker = { name: 'KITMAN_WORK_UNIT', value: 'check-1' }
  const starting = { environ: '', cmdline: '', startCode: 0 }

  const started = {
    environ: 'HOME=/\0KITMAN_WORK_UNIT=work-1:check-1\0',
    cmdline: 'sleep\x00300\0',
    startCode: 94897072840704
  }

  const bareProcess = { ...started, environ: '' }

  it.effect('finds a process that was still starting at the first look', () =>
    Effect.gen(function* () {
      const { files } = fakeProc({ 7: [starting, starting, started], 8: [started] })
      const found = yield* scanProcMarked(files, [marker])

      expect(found.toSorted((one, other) => one.pid - other.pid)).toEqual([
        { pid: 7, command: 'sleep 300' },
        { pid: 8, command: 'sleep 300' }
      ])
    })
  )

  it.live('finds a process that shows its command line before its environment while starting', () =>
    Effect.gen(function* () {
      const commandShown = { ...starting, cmdline: started.cmdline }
      const { files } = fakeProc({ 7: [commandShown, commandShown, commandShown, started] })

      expect(yield* scanProcMarked(files, [marker])).toEqual([{ pid: 7, command: 'sleep 300' }])
    })
  )

  it.live('finds a process that refuses its environment while starting', () =>
    Effect.gen(function* () {
      const refused = { ...starting, environ: undefined }
      const { files } = fakeProc({ 7: [refused, refused, started] })

      expect(yield* scanProcMarked(files, [marker])).toEqual([{ pid: 7, command: 'sleep 300' }])
    })
  )

  it.live('finds a process that finished starting between two reads', () =>
    Effect.gen(function* () {
      const { files } = fakeProc({ 7: [bareProcess, started], 8: [{ ...started, environ: undefined }, started] })

      expect(yield* scanProcMarked(files, [marker])).toEqual([
        { pid: 7, command: 'sleep 300' },
        { pid: 8, command: 'sleep 300' }
      ])
    })
  )

  it.live('stops looking at one that never finishes starting', () =>
    Effect.gen(function* () {
      const { files, looks } = fakeProc({ 7: [starting] })

      expect(yield* scanProcMarked(files, [marker])).toEqual([])
      expect(looks.get('7')).toBe(11)
    })
  )

  it.live('does not wait for a process with no environment, one of another user, a zombie or a kernel thread', () =>
    Effect.gen(function* () {
      const bare = fakeProc({ 7: [bareProcess] })
      // Linux shows a `start_code` of 1 to a user who may not inspect the process.
      const anotherUsers = fakeProc({ 7: [{ ...started, environ: undefined, startCode: 1 }] })
      const zombie = fakeProc({ 7: [starting] }, 'Z 1 1 1 0 -1 4194304')
      const kernelThread = fakeProc({ 7: [starting] }, 'S 2 0 0 0 -1 2129984')

      for (const { files, looks } of [bare, anotherUsers, zombie, kernelThread]) {
        expect(yield* scanProcMarked(files, [marker])).toEqual([])
        expect(looks.get('7')).toBe(2)
      }
    })
  )
})

describe('Step processes', () => {
  it.live('stops scanning immediately on round 0 when no matching processes are found', () =>
    Effect.gen(function* () {
      let scans = 0

      const table: ProcessTable = {
        marked: () => Effect.sync(() => ((scans += 1), [])),
        markedAny: () => Effect.sync(() => ((scans += 1), [])),
        signal: () => Effect.void,
        alive: () => Effect.succeed(false),
        startTimes: () => Effect.succeed(new Map())
      }

      expect(yield* makeStepProcesses(table, options).reapAttempt('runner-1', 'attempt-empty')).toEqual([])
      expect(scans).toBe(1)
    })
  )

  it.live('stops what the checks of a Work Unit started when it is reaped', () =>
    Effect.gen(function* () {
      const { table, signals } = fakeTable(
        [
          { pid: 21, command: 'bun run test', env: workUnitProcessEnvironment('runner-1', 'work-1', {}) },
          {
            pid: 22,
            command: 'bun fixtures/npm-registry.ts',
            env: workUnitProcessEnvironment('runner-1', 'work-1', { KITMAN_WORK_UNIT: 'outer' })
          },
          { pid: 23, command: 'bun run test', env: workUnitProcessEnvironment('runner-1', 'work-2', {}) }
        ],
        []
      )

      expect(yield* makeStepProcesses(table, options).reapAttempt('runner-1', 'work-1')).toEqual([])
      expect(signals).toEqual(['21 SIGTERM', '22 SIGTERM'])
    })
  )

  it.live('says whether the checks of a Work Unit still run', () =>
    Effect.gen(function* () {
      const { table, exit } = fakeTable(
        [
          { pid: 21, command: 'bun run test', env: workUnitProcessEnvironment('runner-1', 'work-1', {}) },
          { pid: 23, command: 'bun run test', env: workUnitProcessEnvironment('runner-1', 'work-2', {}) }
        ],
        []
      )

      const processes = makeStepProcesses(table, options)

      expect(yield* processes.attemptRunning('runner-1', 'work-1')).toBe(true)
      exit(21)
      expect(yield* processes.attemptRunning('runner-1', 'work-1')).toBe(false)
      expect(yield* processes.attemptRunning('runner-1', 'work-2')).toBe(true)
    })
  )

  describe('looking for a command the agent started', () => {
    const env = stepProcessEnvironment('runner-1', 'attempt-1', {})

    const harness = [
      { pid: 31, command: '/opt/opencode run --auto', env, startedAt: 1_000 },
      { pid: 32, command: 'kitman mcp run', env, startedAt: 2_000 },
      { pid: 33, command: 'socat UNIX-LISTEN:/tmp/proxy.sock,fork TCP:localhost:3128', env, startedAt: 900 }
    ]

    const firstCall = 5_000

    const watched = (table: ProcessTable, inContainer: readonly StartedProcess[] = []) =>
      makeStepProcesses(table, options).watchCommands('runner-1', 'attempt-1', {
        harnessDaemons: ['opencode-pty'],
        inContainer: Effect.sync(() => [...inContainer])
      })

    const running = (...later: Parameters<typeof fakeTable>[0]) =>
      watched(fakeTable([...harness, ...later], []).table)(firstCall)

    it.effect('finds one that started since its first tool call, until it ends', () =>
      Effect.gen(function* () {
        const { table, exit } = fakeTable(
          [...harness, { pid: 41, command: 'sh ./measure.sh', env, startedAt: 5_000 }],
          []
        )

        const commandRunning = watched(table)

        expect(yield* commandRunning(firstCall)).toBe(true)
        exit(41)
        expect(yield* commandRunning(firstCall)).toBe(false)
      })
    )

    it.effect('takes an MCP server for its Harness’s once it has exited and been started again', () =>
      Effect.gen(function* () {
        const { table, exit, replace } = fakeTable(harness, [])
        const commandRunning = watched(table)

        expect(yield* commandRunning(firstCall)).toBe(false)
        exit(32)
        expect(yield* commandRunning(firstCall)).toBe(false)
        replace({ pid: 47, command: 'kitman mcp run', env, startedAt: 9_000 })
        expect(yield* commandRunning(firstCall)).toBe(false)
      })
    )

    it.effect('finds one that runs in the attempt’s container, where this host cannot see it', () =>
      Effect.gen(function* () {
        const { table } = fakeTable([{ pid: 30, command: 'docker exec -it agent opencode', env, startedAt: 900 }], [])
        const server = { command: 'kitman mcp run', startedAt: 2_000 }
        const inContainer = [server]
        const commandRunning = watched(table, inContainer)

        expect(yield* commandRunning(firstCall)).toBe(false)
        inContainer.splice(0, 1, { ...server, startedAt: 9_000 })
        expect(yield* commandRunning(firstCall)).toBe(false)
        inContainer.push({ command: 'sh ./measure.sh', startedAt: 9_000 })
        expect(yield* commandRunning(firstCall)).toBe(true)
      })
    )

    it.effect('takes none of what its Harness runs for itself for one', () =>
      Effect.gen(function* () {
        expect(yield* running()).toBe(false)
        // An MCP server started again, and the proxy's fork for one connection.
        expect(yield* running({ pid: 42, command: 'kitman mcp run', env, startedAt: 9_000 })).toBe(false)
        expect(
          yield* running({
            pid: 43,
            command: 'socat UNIX-LISTEN:/tmp/proxy.sock,fork TCP:localhost:3128',
            env,
            startedAt: 9_000
          })
        ).toBe(false)
        expect(
          yield* running({ pid: 44, command: '/cache/bin/opencode-pty daemon --name a', env, startedAt: 9_000 })
        ).toBe(false)
      })
    )

    it.effect('finds one that its Harness’s daemon runs', () =>
      Effect.gen(function* () {
        expect(
          yield* running(
            { pid: 44, command: '/cache/bin/opencode-pty daemon --name a', env, startedAt: 9_000 },
            { pid: 45, command: '/usr/bin/bash -c ./measure', env, startedAt: 9_001 }
          )
        ).toBe(true)
      })
    )

    it.effect('takes no other attempt’s for its own', () =>
      Effect.gen(function* () {
        expect(
          yield* running({
            pid: 46,
            command: 'sh ./measure.sh',
            env: stepProcessEnvironment('runner-1', 'attempt-2', {}),
            startedAt: 9_000
          })
        ).toBe(false)
      })
    )
  })

  it.live(
    'removes what an attempt created through Docker when it ends, and what a crashed Runner’s attempts left',
    () =>
      Effect.gen(function* () {
        const { table } = fakeTable([], [])
        const removed: string[] = []
        let failing = true

        const containers: StepContainers = {
          environment: (runnerId, attemptId) => Effect.succeed({ DOCKER_HOST: `unix:///${runnerId}/${attemptId}` }),
          checkEnvironment: () => Effect.succeed({}),
          remove: label =>
            Effect.sync(() => {
              removed.push(label)

              return !(failing && label === 'kitman.step-attempt.attempt-2')
            })
        }

        const processes = makeStepProcesses(table, { ...options, containers })

        expect(yield* Effect.scoped(processes.dockerEnvironment('runner-1', 'attempt-1'))).toEqual({
          DOCKER_HOST: 'unix:///runner-1/attempt-1'
        })
        yield* Effect.scoped(processes.dockerEnvironment('runner-1', 'attempt-2'))

        yield* processes.reapAttempt('runner-1', 'attempt-1')
        yield* processes.reapAttempt('runner-1', 'attempt-2')
        // Never given a Docker environment, so nothing of its is in Docker.
        yield* processes.reapAttempt('runner-1', 'attempt-3')
        yield* processes.reapRunner('runner-1')
        expect(removed).toEqual([
          'kitman.step-attempt.attempt-1',
          'kitman.step-attempt.attempt-2',
          'kitman.step-runner.runner-1'
        ])

        // What Docker could not remove then is tried again with each report.
        failing = false
        yield* processes.problems
        yield* until(() => removed.length > 3)
        yield* processes.problems
        yield* Effect.sleep(20)
        expect(removed.slice(3)).toEqual(['kitman.step-attempt.attempt-2'])
      })
  )

  it.live(
    'leaves the containers of a running attempt when its reports try again what a crashed Runner’s attempts left',
    () =>
      Effect.gen(function* () {
        const { table } = fakeTable([], [])
        const removed: string[] = []

        // Docker refuses part of what the Runner's start removes, such as a volume a container outside Kitman uses.
        const containers: StepContainers = {
          environment: (runnerId, attemptId) => Effect.succeed({ DOCKER_HOST: `unix:///${runnerId}/${attemptId}` }),
          checkEnvironment: () => Effect.succeed({}),
          remove: label =>
            Effect.sync(() => {
              removed.push(label)

              return label !== 'kitman.step-runner.runner-1'
            })
        }

        const processes = makeStepProcesses(table, { ...options, containers })

        yield* processes.reapRunner('runner-1')
        removed.length = 0

        // A Step starts, and what it creates through Docker carries the Runner's label too.
        yield* Effect.scoped(processes.dockerEnvironment('runner-1', 'attempt-1'))

        // The Runner's heartbeats while the Step runs.
        yield* processes.problems
        yield* Effect.sleep(20)
        yield* processes.problems
        yield* Effect.sleep(20)

        expect(removed).not.toContain('kitman.step-runner.runner-1')
      })
  )

  it.live('stops removing what a crashed Runner’s attempts left before a new attempt can create anything', () =>
    Effect.gen(function* () {
      const { table } = fakeTable([], [])
      const removed: string[] = []
      const events: string[] = []
      const runnerLabel = 'kitman.step-runner.runner-1'
      let hangs = false

      const containers: StepContainers = {
        environment: (runnerId, attemptId) =>
          Effect.sync(() => {
            events.push('environment')

            return { DOCKER_HOST: `unix:///${runnerId}/${attemptId}` }
          }),
        checkEnvironment: () => Effect.succeed({}),
        remove: label =>
          Effect.suspend(() => {
            removed.push(label)

            if (!hangs) return Effect.succeed(false)

            if (label !== runnerLabel) return Effect.succeed(true)

            events.push('removing')

            return Effect.onInterrupt(Effect.never, () => Effect.sync(() => events.push('stopped')))
          })
      }

      const processes = makeStepProcesses(table, { ...options, containers })

      yield* processes.reapRunner('runner-1')
      yield* Effect.scoped(processes.dockerEnvironment('runner-1', 'attempt-1'))
      yield* processes.reapAttempt('runner-1', 'attempt-1')
      events.length = 0
      removed.length = 0
      hangs = true

      // An idle Runner's heartbeat starts removing again, and a Step is claimed before Docker answers.
      yield* processes.problems
      yield* until(() => events.includes('removing'))
      yield* Effect.scoped(processes.dockerEnvironment('runner-1', 'attempt-2')).pipe(Effect.timeout('1 second'))
      expect(events).toEqual(['removing', 'stopped', 'environment'])

      // The rest is still removed, and the Runner's label waits for the attempt's end.
      yield* until(() => removed.length > 1)
      yield* processes.problems
      yield* Effect.sleep(20)
      expect(removed).toEqual([runnerLabel, 'kitman.step-attempt.attempt-1'])

      yield* processes.reapAttempt('runner-1', 'attempt-2')

      // A heartbeat removes nothing while what the one before it began has not ended.
      while (removed.length < 4) {
        yield* processes.problems
        yield* Effect.sleep(1)
      }

      expect(removed.slice(2)).toEqual(['kitman.step-attempt.attempt-2', runnerLabel])
    })
  )

  it.live('reports without waiting for a Docker that does not answer, and asks it again only once it has', () =>
    Effect.gen(function* () {
      const { table } = fakeTable([], [])
      let removals = 0
      const answered = yield* Deferred.make<boolean>()

      const containers: StepContainers = {
        environment: () => Effect.succeed({ DOCKER_HOST: 'unix:///docker.sock' }),
        checkEnvironment: () => Effect.succeed({}),
        remove: () =>
          Effect.andThen(
            Effect.sync(() => (removals += 1)),
            removals === 0 ? Effect.succeed(false) : Deferred.await(answered)
          )
      }

      const processes = makeStepProcesses(table, { ...options, containers })

      yield* Effect.scoped(processes.dockerEnvironment('runner-1', 'attempt-1'))
      yield* processes.reapAttempt('runner-1', 'attempt-1')

      expect(yield* processes.problems.pipe(Effect.timeout('1 second'))).toEqual([])
      expect(yield* processes.problems.pipe(Effect.timeout('1 second'))).toEqual([])
      yield* until(() => removals > 1)
      yield* Effect.sleep(20)
      expect(removals).toBe(2)

      yield* Deferred.succeed(answered, true)
      yield* Effect.sleep(20)
      yield* processes.problems
      yield* Effect.sleep(20)
      expect(removals).toBe(2)
    })
  )

  it.live('gives no Docker environment where the Runner has no Docker to stand in front of', () =>
    Effect.gen(function* () {
      const { table } = fakeTable([], [])

      expect(
        yield* Effect.scoped(makeStepProcesses(table, options).dockerEnvironment('runner-1', 'attempt-1'))
      ).toEqual({})
    })
  )
  it.live('stops what an attempt started and reports nothing once all of it is gone', () =>
    Effect.gen(function* () {
      const { table, signals } = fakeTable(
        [
          { pid: 10, command: 'claude', env: stepProcessEnvironment('runner-1', 'attempt-1') },
          { pid: 11, command: 'bun stub-mcp.mjs', env: stepProcessEnvironment('runner-1', 'attempt-1') },
          { pid: 12, command: 'claude', env: stepProcessEnvironment('runner-1', 'attempt-2') }
        ],
        []
      )

      const processes = makeStepProcesses(table, options)

      expect(yield* processes.reapAttempt('runner-1', 'attempt-1')).toEqual([])
      expect(signals).toEqual(['10 SIGTERM', '11 SIGTERM'])
      expect(yield* processes.problems).toEqual([])
    })
  )

  it.live('lists a process it could not stop as a Runner Problem until it is gone', () =>
    Effect.gen(function* () {
      const { table, signals, exit } = fakeTable(
        [
          { pid: 10, command: 'claude', env: stepProcessEnvironment('runner-1', 'attempt-1') },
          { pid: 11, command: 'bun stub-mcp.mjs', env: stepProcessEnvironment('runner-1', 'attempt-1') }
        ],
        [11]
      )

      const processes = makeStepProcesses(table, options)

      expect(yield* processes.reapAttempt('runner-1', 'attempt-1')).toEqual([{ pid: 11, command: 'bun stub-mcp.mjs' }])
      expect(signals).toEqual(['10 SIGTERM', '11 SIGTERM', '11 SIGKILL'])

      expect(yield* processes.problems).toEqual([
        {
          code: 'processes_unreaped',
          message: '1 process a finished Step started could not be stopped: 11 bun stub-mcp.mjs',
          fix: "Find out why it ignores `SIGKILL`, such as waiting on a hung disk or network mount, or run by another user, as through `sudo`, and stop it on the Runner's host: `sudo kill -9 11`"
        }
      ])

      exit(11)

      expect(yield* processes.problems).toEqual([])
    })
  )

  it.live('leaves alone a process that took the pid of one it could not stop', () =>
    Effect.gen(function* () {
      const { table, signals, replace } = fakeTable(
        [{ pid: 11, command: 'bun stub-mcp.mjs', env: stepProcessEnvironment('runner-1', 'attempt-1') }],
        [11]
      )

      const processes = makeStepProcesses(table, options)

      yield* processes.reapAttempt('runner-1', 'attempt-1')
      replace({ pid: 11, command: 'vim', env: {} })
      signals.length = 0

      expect(yield* processes.problems).toEqual([])
      expect(signals).toEqual([])
    })
  )

  it.live('stops what an agent started in a Runner that runs inside its Step', () =>
    Effect.gen(function* () {
      const outer = stepProcessEnvironment('runner-1', 'attempt-1', {})

      const inner = stepProcessEnvironment('runner-2', 'attempt-2', outer)

      expect(inner).toMatchObject({
        KITMAN_STEP_RUNNER: 'runner-1:runner-2',
        KITMAN_STEP_ATTEMPT: 'attempt-1:attempt-2'
      })
      expect(inner.HC_SESSION).not.toBe(outer.HC_SESSION)

      const { table, signals } = fakeTable(
        [
          { pid: 10, command: 'kitman runner', env: outer },
          { pid: 11, command: 'claude', env: stepProcessEnvironment('runner-2', 'attempt-2', outer) }
        ],
        []
      )

      expect(yield* makeStepProcesses(table, options).reapAttempt('runner-1', 'attempt-1')).toEqual([])
      expect(signals).toEqual(['10 SIGTERM', '11 SIGTERM'])
    })
  )

  it.live('stops what an attempt started in its scope, whatever its environment', () =>
    Effect.gen(function* () {
      const { table, signals } = fakeTable(
        [
          { pid: 10, command: 'claude', env: stepProcessEnvironment('runner-1', 'attempt-1', {}) },
          { pid: 11, command: 'sleep 300', env: {} }
        ],
        []
      )

      const scopes = {
        contain: (_runnerId: string, attemptId: string, argv: readonly string[]) =>
          Effect.succeed(['scoped', attemptId, ...argv]),
        processes: (runnerId: string, attemptId?: string) =>
          Effect.succeed(
            runnerId === 'runner-1' && attemptId === 'attempt-1' ? [{ pid: 11, command: 'sleep 300' }] : []
          )
      }

      const processes = makeStepProcesses(table, { ...options, scopes })

      expect(yield* processes.contain('runner-1', 'attempt-1', ['claude'], 'io')).toEqual([
        'scoped',
        'attempt-1',
        'claude'
      ])
      expect(yield* processes.reapAttempt('runner-1', 'attempt-1')).toEqual([])
      expect(signals.toSorted()).toEqual(['10 SIGTERM', '11 SIGTERM'])
    })
  )

  it.live("names a process by ps's command line, never by the environment ps -E appends to it", () =>
    Effect.gen(function* () {
      const listings = {
        environment: [
          '  41 claude --model opus ANTHROPIC_API_KEY=sk-secret KITMAN_STEP_ATTEMPT=attempt-0:attempt-1 HOME=/home/user',
          '  42 claude KITMAN_STEP_ATTEMPT=attempt-2',
          '  43 vim KITMAN_STEP_ATTEMPT=attempt-10'
        ].join('\n'),
        commands: ['  41 claude --model opus', '  42 claude', '  43 vim'].join('\n')
      }

      const table = yield* psProcessTable.pipe(
        Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
          ChildProcessSpawner.make(command =>
            spawner.spawn(
              ChildProcess.make('printf', [
                '%s',
                Predicate.isTagged(command, 'StandardCommand') && command.args.includes('-E')
                  ? listings.environment
                  : listings.commands
              ])
            )
          )
        )
      )

      expect(yield* table.marked({ name: 'KITMAN_STEP_ATTEMPT', value: 'attempt-1' })).toEqual([
        { pid: 41, command: 'claude --model opus' }
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('reads when processes started from how long ps says they have run', () =>
    Effect.gen(function* () {
      const table = yield* psProcessTable.pipe(
        Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
          ChildProcessSpawner.make(() =>
            spawner.spawn(ChildProcess.make('printf', ['%s', '   41       00:05\n   42 1-01:00:00\n']))
          )
        )
      )

      yield* TestClock.setTime(200_000_000)

      expect(yield* table.startTimes([41, 42, 43])).toEqual(
        new Map([
          [41, 199_995_000],
          [42, 110_000_000]
        ])
      )
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('stops what any attempt of a crashed Runner started', () =>
    Effect.gen(function* () {
      const { table, signals } = fakeTable(
        [
          { pid: 10, command: 'claude', env: stepProcessEnvironment('runner-1', 'attempt-1') },
          { pid: 11, command: 'claude', env: stepProcessEnvironment('runner-1', 'attempt-2') },
          { pid: 12, command: 'claude', env: stepProcessEnvironment('runner-2', 'attempt-3') }
        ],
        []
      )

      expect(yield* makeStepProcesses(table, options).reapRunner('runner-1')).toEqual([])
      expect(signals).toEqual(['10 SIGTERM', '11 SIGTERM'])
    })
  )

  it('reports a host whose agents can detach out of reach as a Runner Problem', () => {
    expect(stepProcessesUncontained({ sandbox: 'host', scoped: false, platform: 'linux' })?.code).toBe(
      'processes_uncontained'
    )
    expect(stepProcessesUncontained({ sandbox: 'srt', scoped: false, platform: 'darwin' })?.code).toBe(
      'processes_uncontained'
    )
  })

  it('reports nothing where a scope, srt’s PID namespace or a container holds every process', () => {
    expect(stepProcessesUncontained({ sandbox: 'host', scoped: true, platform: 'linux' })).toBeUndefined()
    expect(stepProcessesUncontained({ sandbox: 'srt', scoped: false, platform: 'linux' })).toBeUndefined()
    expect(stepProcessesUncontained({ sandbox: 'docker', scoped: false, platform: 'darwin' })).toBeUndefined()
    expect(stepProcessesUncontained({ sandbox: 'vm', scoped: false, platform: 'linux' })).toBeUndefined()
  })

  it.live('tells a command an agent started from what ran before it, in this host’s own process table', () =>
    Effect.gen(function* () {
      const runnerId = `runner-command-${process.pid}`
      const attemptId = `attempt-command-${process.pid}`
      const processes = makeStepProcesses(yield* systemProcessTable, options)
      const before = yield* Clock.currentTimeMillis
      const pid = yield* startDetachedGrandchild(stepProcessEnvironment(runnerId, attemptId))

      yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(pid)))

      const commandRunning = (startedAfter: number) =>
        processes.watchCommands(runnerId, attemptId, { harnessDaemons: [] })(startedAfter)

      expect(
        yield* commandRunning(before - 1_000).pipe(
          Effect.repeat({ until: found => found, schedule: Schedule.spaced('20 millis'), times: 50 })
        )
      ).toBe(true)
      expect(yield* commandRunning((yield* Clock.currentTimeMillis) + 5_000)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe.skipIf(process.platform !== 'linux')('on Linux', () => {
    it.live("finds a detached process by its attempt in this host's process table", () =>
      Effect.gen(function* () {
        // Ids of its own, as a Runner another test starts stops whatever its id names.
        const runnerId = `runner-table-${process.pid}`
        const attemptId = `attempt-table-${process.pid}`
        const marker = { name: 'KITMAN_STEP_ATTEMPT', value: attemptId }
        const table = yield* systemProcessTable
        const pid = yield* startDetachedGrandchild(stepProcessEnvironment(runnerId, attemptId))

        yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(pid)))

        // A process mid-exec shows an empty environment for a moment.
        const found = yield* table
          .marked(marker)
          .pipe(
            Effect.repeat({ until: marked => marked.length > 0, schedule: Schedule.spaced('20 millis'), times: 50 })
          )

        expect(found).toEqual([{ pid, command: expect.stringMatching(/sleep 300$/) }])
        expect(yield* makeStepProcesses(table).reapAttempt(runnerId, attemptId)).toEqual([])
        expect(yield* table.marked(marker)).toEqual([])
        expect(yield* table.alive(pid)).toBe(false)

        const stillAlive = yield* Effect.sync(() => processAlive(pid)).pipe(
          Effect.repeat({ until: alive => !alive, schedule: Schedule.spaced('10 millis'), times: 200 })
        )

        expect(stillAlive).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  describe.skipIf(process.platform !== 'linux')('with a systemd that takes no OOMPolicy for a scope', () => {
    it.live('gives a Step no memory limit, which could end its agent', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-old-systemd-' })
        yield* fs.writeFileString(
          `${bin}/systemd-run`,
          '#!/bin/sh\ncase "$*" in *OOMPolicy*) echo "Unknown assignment: OOMPolicy=continue" >&2; exit 1 ;; esac\n',
          { mode: 0o755 }
        )

        yield* Effect.acquireRelease(
          Effect.map(optionalEnv('PATH'), path => vi.stubEnv('PATH', `${bin}:${path}`)),
          () => Effect.sync(() => vi.unstubAllEnvs())
        )

        const processes = makeStepProcesses(yield* systemProcessTable, { scopes: yield* systemdScopes })
        const argv = yield* processes.contain('runner-1', 'attempt-1', ['agent'], 'io')

        expect(argv).toContain('systemd-run')
        expect(argv.join(' ')).not.toMatch(/Memory|OOMPolicy/u)
        expect(yield* processes.watchMemory('runner-1', 'attempt-1')).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  describe.skipIf(!systemdScopesRun)('with a systemd user manager', () => {
    it.live('kills a grandchild that detached and cleared its environment in an attempt’s scope', () =>
      Effect.gen(function* () {
        const runnerId = 'runner-scope-test'
        const slice = runnerSliceName(runnerId)
        const attemptId = `attempt-scope-${process.pid}`
        const scopes = yield* systemdScopes

        yield* Effect.addFinalizer(() =>
          Effect.ignore(runCommand('systemctl', ['--user', 'stop', slice])).pipe(
            Effect.andThen(Effect.ignore(runCommand('systemctl', ['--user', 'revert', slice])))
          )
        )

        expect(scopes).toBeDefined()

        if (scopes === undefined) return

        const processes = makeStepProcesses(yield* systemProcessTable, { scopes })

        const [command = '', ...args] = yield* processes.contain(
          runnerId,
          attemptId,
          [process.execPath, '-e', startsBareSleep],
          'io'
        )

        const pid = Number(
          (yield* (yield* ChildProcessSpawner.ChildProcessSpawner).string(ChildProcess.make(command, args))).trim()
        )

        yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(pid)))

        expect(processAlive(pid)).toBe(true)
        // In the Runner's slice, beside the user's app.slice, so the slice's CPU weight covers it.
        expect(readFileSync(`/proc/${pid}/cgroup`, 'utf8')).toMatch(
          new RegExp(`/user@\\d+\\.service/${escapeRegExp(runnerSliceName(runnerId))}/[^/]+\\.scope\\n`, 'u')
        )
        // An io Step's shell gives way to compute work on a busy machine.
        expect(
          readFileSync(
            `/sys/fs/cgroup${readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().replace('0::', '')}/cpu.weight`,
            'utf8'
          ).trim()
        ).toBe(String(cpuWeight.io))
        expect(yield* scopes.processes(runnerId, attemptId)).toEqual([
          { pid, command: expect.stringMatching(/sleep 300$/) }
        ])
        expect(yield* processes.reapAttempt(runnerId, attemptId)).toEqual([])
        expect(processAlive(pid)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'kills what a check detached with a cleared environment, in the scope that holds the check to its budget',
      () =>
        Effect.gen(function* () {
          const runnerId = `runner-check-scope-${process.pid}`
          const slice = runnerSliceName(runnerId)
          const fs = yield* FileSystem.FileSystem
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-check-scope-' })
          const processes = makeStepProcesses(yield* systemProcessTable, { scopes: yield* systemdScopes })

          yield* Effect.addFinalizer(() => Effect.ignore(runCommand('systemctl', ['--user', 'stop', slice])))
          yield* fs.writeFileString(`${checkout}/detach.cjs`, startsBareSleep)

          const ran = yield* runLocalChecks({
            checkout,
            checks: [{ name: 'test', command: `'${process.execPath}' detach.cjs > left.pid` }],
            setup: undefined,
            network: { hosts: [], privateHosts: [] },
            secrets: {},
            repositoryHost: undefined,
            budget: verificationBudget({ computeConcurrency: 1 }),
            systemdScope: { scoped: true, runnerId },
            processes: { runnerId, reap: id => Effect.asVoid(processes.reapAttempt(runnerId, id)) }
          })

          const pid = Number(yield* fs.readFileString(`${checkout}/left.pid`))

          yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(pid)))

          expect(ran).toMatchObject([{ name: 'test', status: 'passed' }])
          expect(pid).toBeGreaterThan(0)
          expect(processAlive(pid)).toBe(false)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    describe.skipIf(!onGitHub)('on GitHub only', () => {
      it.live('ends commands that take more memory than a Step may, and never the larger agent that started them', () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const runnerId = `runner-memory-${process.pid}`
          const attemptId = 'attempt-memory'
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-step-memory-' })
          const limit = { memoryMaxBytes: 200 * mib, swapMaxBytes: 5 * mib }
          const scopes = yield* systemdScopesWithin(limit)
          const processes = makeStepProcesses(yield* systemProcessTable, { scopes })

          yield* Effect.addFinalizer(() =>
            Effect.ignore(runCommand('systemctl', ['--user', 'stop', runnerSliceName(runnerId)]))
          )

          const appears = (file: string) =>
            fs
              .exists(`${dir}/${file}`)
              .pipe(
                Effect.repeat({ until: exists => exists, schedule: Schedule.spaced('20 millis') }),
                Effect.timeout('20 seconds')
              )

          // Four commands that together take more than the limit, each less than the agent, once `take` is there.
          yield* fs.writeFileString(
            `${dir}/agent.cjs`,
            `const { existsSync, writeFileSync } = require('node:fs')
const { spawn } = require('node:child_process')
globalThis.held = Buffer.alloc(${50 * mib}, 1)
writeFileSync('ready', '')
setInterval(() => {}, 60_000)
const waiting = setInterval(() => {
  if (!existsSync('start')) return
  clearInterval(waiting)
  const command = 'until [ -e take ]; do sleep 0.02; done; (head -c ${45 * mib} /dev/zero; sleep 3) | tail > /dev/null; echo $? >> ended'
  let left = 4
  for (let nth = 0; nth < 4; nth += 1) spawn('sh', ['-c', command]).on('exit', () => {
    if ((left -= 1) === 0) writeFileSync('done', '')
  })
  writeFileSync('started', '')
}, 20)
`
          )

          const [command = '', ...args] = yield* processes.contain(
            runnerId,
            attemptId,
            [process.execPath, `${dir}/agent.cjs`],
            'io'
          )

          const agent = yield* ChildProcess.make(command, args, { cwd: dir })
          yield* appears('ready')
          const watch = yield* processes.watchMemory(runnerId, attemptId)

          expect(watch?.limitBytes).toBe(limit.memoryMaxBytes)

          if (watch === undefined) return

          expect(yield* watch.ended).toBe(0)
          yield* fs.writeFileString(`${dir}/start`, '')
          yield* appears('started')
          expect(yield* watch.ended).toBe(0)
          yield* fs.writeFileString(`${dir}/take`, '')
          yield* appears('done')

          expect(yield* watch.ended).toBeGreaterThan(0)
          expect(yield* watch.ended).toBe(0)
          expect((yield* fs.readFileString(`${dir}/ended`)).trim().split('\n')).toContain('137')
          expect(yield* agent.isRunning).toBe(true)
          yield* processes.reapAttempt(runnerId, attemptId)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )
    })

    // herdr-core runs its core and terminal holder as systemd services, outside the scope of the agent that started it.
    describe.skipIf(!herdrCoreRuns)('and herdr-core', () => {
      it.live(
        'stops a herdr-core an agent started, with the programs it runs',
        () =>
          Effect.gen(function* () {
            const runnerId = 'runner-herdr-test'
            const slice = runnerSliceName(runnerId)
            const attemptId = `attempt-herdr-${process.pid}`
            const session = `kitman-test-reap-${process.pid}`
            const scopes = yield* systemdScopes
            const processes = makeStepProcesses(yield* systemProcessTable, { scopes })
            const env = { ...stepProcessEnvironment(runnerId, attemptId), HC_SESSION: session }
            const herdrCore = (args: readonly string[]) => runCommand('herdr-core', args, { env })

            yield* Effect.addFinalizer(() =>
              Effect.ignore(herdrCore(['server', 'stop'])).pipe(
                Effect.andThen(
                  Effect.ignore(
                    runCommand('sh', ['-c', `rm -rf "\${XDG_STATE_HOME:-$HOME/.local/state}/herdr-core/${session}"`])
                  )
                ),
                Effect.andThen(Effect.ignore(runCommand('systemctl', ['--user', 'stop', slice]))),
                Effect.andThen(Effect.ignore(runCommand('systemctl', ['--user', 'revert', slice])))
              )
            )

            const core = yield* decodePid(yield* herdrCore(['server', 'start']))
            const terminal = yield* decodeAddress(yield* herdrCore(['run', '--bg', 'sleep', '300']))
            const program = yield* decodePid(yield* herdrCore(['get', terminal.address, '--json']))

            yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(program.pid)))

            expect(processAlive(core.pid)).toBe(true)
            expect(processAlive(program.pid)).toBe(true)
            expect(yield* processes.reapAttempt(runnerId, attemptId)).toEqual([])
            expect(processAlive(core.pid)).toBe(false)
            expect(processAlive(program.pid)).toBe(false)
          }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
        30_000
      )
    })
  })
})
