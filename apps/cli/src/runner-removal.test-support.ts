import { expect } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Terminal from 'effect/Terminal'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a VM's process outlives the Effect that starts it
import { spawn } from 'node:child_process'
import { machine, writeMachines } from './fake-engine-release.test-support'
import { runnerRecord } from './runner-record'
import type { CliTestServices } from './test-support'
import { vmMachine } from './vm-machine.test-support'

export const env = { KITMAN_RUNNER_NAME: 'laptop', PATH: '/usr/bin' }

/** Every file and directory under `home`, but the test's own `release`. */
export const everythingIn = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return (yield* fs.readDirectory(home, { recursive: true })).filter(name => !name.startsWith('release')).sort()
  })

/** The processes that run from `home` or were given a path in it. */
const processesIn = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const pids = (yield* fs.readDirectory('/proc')).filter(name => /^\d+$/u.test(name))

    return yield* Effect.filter(pids, pid =>
      fs.readFileString(`/proc/${pid}/cmdline`).pipe(
        Effect.map(command => command.includes(`${home}/`)),
        Effect.orElseSucceed(() => false)
      )
    )
  })

/** A machine as it was before anything joined it, and what is on it now. */
export const joined = (
  home: string,
  options: Omit<NonNullable<Parameters<typeof vmMachine>[1]>, 'installedEngine'> = {}
) =>
  Effect.gen(function* () {
    const made = yield* vmMachine(home, { ...options, installedEngine: true })
    const before = yield* everythingIn(home)
    yield* made.kitman(['pair', 'kp_one', '--vm'])

    const expectNothingLeft = Effect.gen(function* () {
      expect(yield* everythingIn(home)).toEqual(before)
      expect(yield* processesIn(home)).toEqual([])
      expect(made.services.enabled.size).toBe(0)
    })

    return { ...made, expectNothingLeft, dataDir: `${home}/.kitman/runner/data` }
  })

/** `command` running until the test ends, or something else ends it. */
export const running = (command: string, args: readonly string[]) =>
  Effect.acquireRelease(
    Effect.sync(() => spawn(command, args, { stdio: 'ignore' })),
    program => Effect.sync(() => program.kill('SIGKILL'))
  )

/** A VM's process, which no signal but SIGKILL ends, on the Engine in `directory`, which lists it. */
export const startVm = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const program = `${directory}/state/vm`
    yield* writeMachines(directory, [machine('run-1')])
    yield* fs.makeDirectory(`${directory}/state`, { recursive: true })
    yield* fs.copyFile(yield* fs.realPath('/bin/sh'), program)
    yield* fs.chmod(program, 0o755)
    yield* running(program, ['-c', 'trap "" TERM; while :; do sleep 1; done', `${directory}/state/env-run-1`])
  })

/** The Runner of `code`, started from a credential file as `kitman runner start` does, and its file. */
export const startFromFile = (
  home: string,
  code: string,
  kitman: (args: readonly string[]) => Effect.Effect<void, Error, CliTestServices>
) =>
  Effect.gen(function* () {
    const file = `${home}/mounted/runner.json`
    yield* kitman(['pair', code, '--credential-file', file])
    const started = yield* Effect.forkChild(kitman(['runner', 'start', '--credential-file', file]))

    while ((yield* runnerRecord('runner-7')) === undefined) {
      if (started.pollUnsafe() !== undefined) return yield* Effect.die('the Runner ended before it noted itself')
      yield* Effect.sleep('20 millis')
    }

    yield* Fiber.interrupt(started)

    return file
  })

/** A person at a terminal who answers each question with `answer`, or is not there. */
export const person = (answer: string | undefined) => {
  const asked: string[] = []

  const terminal = Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Effect.die('not resized'),
    readInput: Effect.die('no keys are read'),
    readLine: answer === undefined ? Effect.fail(new Terminal.QuitError()) : Effect.succeed(answer),
    display: text => Effect.sync(() => void asked.push(text))
  })

  return { asked, at: Effect.provideService(Terminal.Terminal, terminal) }
}

export const claudeLogin = encodeJsonStringSync({ kind: 'setup_token', token: 'sk-ant-oat01-planted_Setup-Token' })
