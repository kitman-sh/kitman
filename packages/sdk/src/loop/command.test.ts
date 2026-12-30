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

  it.effect('forwards release metadata for release command and refuses missing or mismatched metadata', () =>
    Effect.gen(function* () {
      const revision = 'a'.repeat(40)
      const other = 'b'.repeat(40)

      const releasing = (request: Parameters<typeof command>[1]) =>
        testLoop(
          defineLoop({
            ...changelog(),
            run: () =>
              command('release', request).pipe(
                Effect.map(result => result.status),
                Effect.catchTag('StepFailed', error => Effect.succeed(error.reason))
              )
          }),
          { input: {}, commands: { release: exited } }
        )

      const ok = yield* releasing({
        run: 'release',
        revision,
        release: { tag: 'v1.4.0', revision, previousTag: 'v1.3.2' }
      })

      expect(ok.result).toEqual(Exit.succeed('exited'))
      expect(ok.commandLaunches).toEqual([
        {
          step: 'release',
          run: 'release',
          revision,
          release: { tag: 'v1.4.0', revision, previousTag: 'v1.3.2' }
        }
      ])

      const missing = yield* releasing({ run: 'release', revision })
      const wrongRun = yield* releasing({ run: 'deploy', revision, release: { tag: 'v1.4.0', revision } })
      const mismatched = yield* releasing({ run: 'release', revision: other, release: { tag: 'v1.4.0', revision } })

      expect(missing.result).toEqual(Exit.succeed('`release` requires release metadata with `tag` and `revision`'))
      expect(wrongRun.result).toEqual(
        Exit.succeed('Only the `release` command takes `release` metadata, and this Step runs `deploy`')
      )
      expect(mismatched.result).toEqual(
        Exit.succeed(`\`release\` metadata revision ${revision} does not match requested revision ${other}`)
      )
    })
  )

  it.effect('sends a build for one platform with its revision and tag, and refuses either without the other', () =>
    Effect.gen(function* () {
      const building = (request: Parameters<typeof command>[1]) =>
        testLoop(
          defineLoop({
            ...changelog(),
            run: () =>
              command('build', request).pipe(
                Effect.map(result => result.status),
                Effect.catchTag('StepFailed', error => Effect.succeed(error.reason))
              )
          }),
          { input: {}, commands: { build: exited } }
        )

      const build = {
        run: 'build',
        revision: 'a'.repeat(40),
        tag: 'v1.4.0',
        platform: 'linux/arm64',
        emulate: true
      } as const

      const built = yield* building(build)
      const other = yield* building({ run: 'changelog', platform: 'linux/arm64' })
      const untagged = yield* building({ run: 'build', platform: 'linux/arm64' })
      const unplaced = yield* building({ run: 'build', tag: 'v1.4.0' })
      const alone = yield* building({ run: 'build', emulate: true })

      expect(built.result).toEqual(Exit.succeed('exited'))
      expect(built.commandLaunches).toEqual([{ step: 'build', ...build }])
      expect(other.result).toEqual(
        Exit.succeed('Only the `build` command takes a `platform`, and this Step runs `changelog`')
      )
      expect(alone.result).toEqual(Exit.succeed('`emulate` needs the `platform` to emulate beside it'))
      expect(untagged.result).toEqual(Exit.succeed('A `platform` needs the `tag` whose images it builds beside it'))
      expect(unplaced.result).toEqual(Exit.succeed('A `tag` needs the `platform` it builds images for beside it'))
      const digests = { 'linux/amd64': { api: `sha256:${'b'.repeat(64)}` } }
      const deployed = yield* building({ run: 'deploy', args: ['v1.4.0'], digests })
      const wrongDigests = yield* building({ run: 'smoke', digests })

      expect(deployed.result).toEqual(Exit.succeed('exited'))
      expect(deployed.commandLaunches).toEqual([{ step: 'build', run: 'deploy', args: ['v1.4.0'], digests }])
      expect(wrongDigests.result).toEqual(
        Exit.succeed('Only the `deploy` command takes `digests`, and this Step runs `smoke`')
      )
      expect(wrongDigests.commandLaunches).toEqual([])
      expect([other, untagged, unplaced, alone].flatMap(refused => refused.commandLaunches)).toEqual([])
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
