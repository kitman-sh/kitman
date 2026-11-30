import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { command, defineLoop, scriptedFailure, testLoop, type CommandResult, type LoopCapability } from './index'

const changelog = (capabilities: readonly LoopCapability[] = ['run_command'], secrets: readonly string[] = []) =>
  defineLoop({
    id: 'changelog',
    title: 'Changelog',
    input: Schema.Struct({}),
    output: Schema.String,
    agents: {},
    checkout: 'read',
    capabilities,
    secrets,
    run: () =>
      command('changelog', {
        run: 'changelog',
        args: ['since v1.0.0', 'a; rm -rf /'],
        revision: 'origin/main',
        env: { FORMAT: 'md' },
        timeout: '5 minutes'
      }).pipe(
        Effect.map(result => (result.status === 'exited' ? `${result.exitCode}: ${result.lastLine}` : result.status)),
        Effect.catchTag('CapabilityDenied', error =>
          Effect.succeed(`${error._tag} ${error.secret ?? error.capability}`)
        )
      )
  })

const exited: CommandResult = {
  status: 'exited',
  exitCode: 0,
  lastLine: 'wrote CHANGELOG.md',
  outputTail: 'reading tags\nwrote CHANGELOG.md',
  durationMs: 1200
}

describe('command', () => {
  it.effect('runs the approved command with its arguments, each one argument, and reads how it exited', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(changelog(), { input: {}, commands: { changelog: exited } })

      expect(run.result).toEqual(Exit.succeed('0: wrote CHANGELOG.md'))
      expect(run.agentLaunches).toEqual([])
      expect(run.commandLaunches).toEqual([
        {
          step: 'changelog',
          run: 'changelog',
          args: ['since v1.0.0', 'a; rm -rf /'],
          revision: 'origin/main',
          env: { FORMAT: 'md' },
          timeoutMillis: 300_000
        }
      ])
      expect(run.steps).toEqual([{ name: 'changelog', kind: 'command', status: 'succeeded', result: exited }])
    })
  )

  it.effect('scripts each status by Step name, and one left out is missing', () =>
    Effect.gen(function* () {
      const missing = yield* testLoop(changelog(), { input: {} })

      const interrupted = yield* testLoop(changelog(), {
        input: {},
        commands: { changelog: { status: 'interrupted' } }
      })

      const failed = yield* testLoop(changelog(), {
        input: {},
        commands: { changelog: scriptedFailure('did not exit within 5 minutes') }
      })

      expect(missing.result).toEqual(Exit.succeed('missing'))
      expect(interrupted.result).toEqual(Exit.succeed('interrupted'))
      expect(Exit.isFailure(failed.result)).toBe(true)
    })
  )

  it.effect('replays from the journal without running the command again', () =>
    Effect.gen(function* () {
      const first = yield* testLoop(changelog(), { input: {}, commands: { changelog: exited } })
      const replayed = yield* testLoop(changelog(), { input: {}, journal: first.journal })

      expect(replayed.result).toEqual(Exit.succeed('0: wrote CHANGELOG.md'))
      expect(replayed.commandLaunches).toEqual([])
      expect(replayed.activities).toEqual([])
    })
  )

  it.effect('is refused with CapabilityDenied when the Run was not granted run_command', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(changelog(), { input: {}, commands: { changelog: exited }, grant: [] })

      expect(run.result).toEqual(Exit.succeed('CapabilityDenied run_command'))
      expect(run.commandLaunches).toEqual([])
    })
  )

  it.effect('refuses a Secret its Loop does not declare, and passes on one it does', () =>
    Effect.gen(function* () {
      const naming = (secrets: readonly string[]) =>
        defineLoop({
          ...changelog(['run_command'], secrets),
          run: () =>
            command('smoke', { run: 'smoke', secrets: ['API_TOKEN'] }).pipe(
              Effect.map(result => result.status),
              Effect.catchTag('CapabilityDenied', error => Effect.succeed(`denied ${error.secret}`))
            )
        })

      const undeclared = yield* testLoop(naming([]), { input: {} })
      const declared = yield* testLoop(naming(['API_TOKEN']), { input: {}, commands: { smoke: exited } })

      expect(undeclared.result).toEqual(Exit.succeed('denied API_TOKEN'))
      expect(undeclared.commandLaunches).toEqual([])
      expect(declared.result).toEqual(Exit.succeed('exited'))
      expect(declared.commandLaunches).toEqual([{ step: 'smoke', run: 'smoke', secrets: ['API_TOKEN'] }])
    })
  )
})
