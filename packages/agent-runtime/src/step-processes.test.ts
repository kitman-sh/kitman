import { describe, expect, it } from '@effect/vitest'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'
import { processAlive, startDetachedGrandchild, stopProcess } from './detached-process.test-support'
import {
  makeStepProcesses,
  psProcessTable,
  stepProcessEnvironment,
  stepProcessesUncontained,
  systemdScopes,
  systemProcessTable,
  type ProcessTable,
  type StepProcess
} from './step-processes'

/** A process table whose processes carry `env`; those in `stubborn` outlive every signal. */
const fakeTable = (
  processes: readonly (StepProcess & { readonly env: Record<string, string> })[],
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
    alive: pid => Effect.sync(() => running.has(pid))
  }

  return {
    table,
    signals,
    exit: (pid: number) => running.delete(pid),
    replace: (entry: StepProcess & { readonly env: Record<string, string> }) => running.set(entry.pid, entry)
  }
}

const systemdScopesRun =
  process.platform === 'linux' &&
  (await Effect.runPromise(
    runCommand('systemd-run', ['--user', '--scope', '--quiet', '--collect', '--', 'true']).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.provide(BunServices.layer)
    )
  ))

// A detached `sleep 300` with an empty environment, which no marker can find; its pid.
const startsBareSleep =
  "const c = require('node:child_process').spawn('/bin/sh', ['-c', 'exec sleep 300'], { detached: true, stdio: 'ignore', env: {} }); c.unref(); console.log(c.pid)"

const options = { termGraceMs: 20, killGraceMs: 20, pollMs: 5 }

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

describe('Step processes', () => {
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

      expect(stepProcessEnvironment('runner-2', 'attempt-2', outer)).toEqual({
        KITMAN_STEP_RUNNER: 'runner-1:runner-2',
        KITMAN_STEP_ATTEMPT: 'attempt-1:attempt-2'
      })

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

      expect(yield* processes.contain('runner-1', 'attempt-1', ['claude'])).toEqual(['scoped', 'attempt-1', 'claude'])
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
  })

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
        expect(processAlive(pid)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  describe.skipIf(!systemdScopesRun)('with a systemd user manager', () => {
    it.live('kills a grandchild that detached and cleared its environment in an attempt’s scope', () =>
      Effect.gen(function* () {
        const runnerId = `runner-scope-${process.pid}`
        const attemptId = `attempt-scope-${process.pid}`
        const scopes = yield* systemdScopes

        expect(scopes).toBeDefined()

        if (scopes === undefined) return

        const processes = makeStepProcesses(yield* systemProcessTable, { scopes })

        const [command = '', ...args] = yield* processes.contain(runnerId, attemptId, [
          process.execPath,
          '-e',
          startsBareSleep
        ])

        const pid = Number(
          (yield* (yield* ChildProcessSpawner.ChildProcessSpawner).string(ChildProcess.make(command, args))).trim()
        )

        yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(pid)))

        expect(processAlive(pid)).toBe(true)
        expect(yield* scopes.processes(runnerId, attemptId)).toEqual([
          { pid, command: expect.stringMatching(/sleep 300$/) }
        ])
        expect(yield* processes.reapAttempt(runnerId, attemptId)).toEqual([])
        expect(processAlive(pid)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    // herdr-core runs its core and terminal holder as systemd services, outside the scope of the agent that started it.
    describe.skipIf(!herdrCoreRuns)('and herdr-core', () => {
      it.live(
        'stops a herdr-core an agent started, with the programs it runs',
        () =>
          Effect.gen(function* () {
            const runnerId = `runner-herdr-${process.pid}`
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
                )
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
