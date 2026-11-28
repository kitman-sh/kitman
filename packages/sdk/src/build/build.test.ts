import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { digestSha256 } from '@kitman/core/crypto'
import { KitDeclarations } from '@kitman/core/kit-declarations'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CheckFailed, ReplayDiverged, StepNamedTwice } from '../loop/check'
import { fixture, runBundle, sdk } from './build.test-support'
import { buildKit, DependencyInstallFailed } from './index'

const buildError = (name: string) => Effect.flip(Effect.flatMap(fixture('packages', name), buildKit))

describe('buildKit', () => {
  it.live(
    'bundles a Kit with an npm dependency into one module that runs its Loop with nothing but bun',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const built = yield* Effect.flatMap(fixture('packages', 'greeting'), buildKit)

        const instructions = (yield* fs.readFileString(
          `${yield* sdk}/fixtures/packages/greeting/agents/writer.md`
        )).trim()

        expect(yield* Schema.decodeEffect(KitDeclarations)(built.declarations)).toEqual(built.declarations)
        expect(built.name).toBe('greeting-package')
        expect(built.declarations.loops.map(loop => loop.id)).toEqual(['greet'])
        expect(built.declarations.agents).toEqual({
          writer: {
            instructions,
            harness: 'codex',
            model: 'gpt-5',
            fallbacks: [{ harness: 'pi', effort: 'low' }, { harness: 'claude' }]
          },
          reviewer: { extends: 'writer', instructions: 'Review the greeting.' }
        })
        expect(built.declarations.schedules).toEqual({
          morning: {
            name: 'Morning greeting',
            loop: 'greet',
            input: { name: 'Ada' },
            rule: { frequency: 'daily', hour: 8, minute: 0 },
            timezone: 'Europe/Copenhagen'
          }
        })
        expect(built.declarations.carried).toEqual([
          {
            name: 'greeting-package',
            version: '0.0.0',
            setup: built.setupArchives[0]?.digest,
            loops: ['greet'],
            agents: ['writer', 'reviewer']
          }
        ])
        expect(built.protocolVersion).toBe(5)
        expect(built.digest).toBe(digestSha256(built.bundle, 'hex'))
        expect(built.provenance).toEqual({ clean: false })

        const { exitCode, calls } = yield* runBundle(built.bundle, 'greet')

        expect(exitCode).toBe(0)
        expect(calls.map(call => call.rpc)).toEqual(['RecordActivity', 'FinishProgram'])
        expect(calls.at(-1)?.payload).toMatchObject({
          outcome: { status: 'completed', output: { greeting: 'HELLO ADA!' } }
        })

        for (const { headers } of calls)
          expect(headers).toMatchObject({
            authorization: 'Bearer program-credential',
            'x-kitman-runner-id': 'runner-1',
            'x-kitman-rpc-protocol': '5'
          })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    120_000
  )

  it.live(
    'builds an unchanged Kit to the same digest, even when its builds overlap',
    () =>
      Effect.gen(function* () {
        const directory = yield* fixture('packages', 'greeting')
        const builds = yield* Effect.all([buildKit(directory), buildKit(directory)], { concurrency: 2 })
        const later = yield* buildKit(directory)

        expect(new Set([...builds, later].map(built => built.digest)).size).toBe(1)
        expect(new TextDecoder().decode(later.bundle)).toContain('// .kitman-build-entry.ts\n')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    120_000
  )

  it.live(
    'records the repository and commit a clean checkout was built from',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const directory = yield* fixture('packages', 'greeting')
        const git = (...args: string[]) => spawner.string(ChildProcess.make('git', args, { cwd: directory }))

        yield* fs.writeFileString(`${directory}/.gitignore`, 'node_modules\n')
        yield* git('init', '--quiet')
        yield* git('remote', 'add', 'origin', 'https://gitlab.example/kitman/greeting.git')
        yield* git('add', '.')
        yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.com', 'commit', '--quiet', '-m', 'Kit')

        const commit = (yield* git('rev-parse', 'HEAD')).trim()

        expect((yield* buildKit(directory)).provenance).toEqual({
          repository: 'https://gitlab.example/kitman/greeting.git',
          commit,
          clean: true
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    'refuses a Loop whose check fails',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('failing-check')

        expect(error).toBeInstanceOf(CheckFailed)
        expect(error).toMatchObject({ loop: 'broken', check: 'runs' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    'refuses a Loop that names a Step twice',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('duplicate-step')

        expect(error).toBeInstanceOf(StepNamedTwice)
        expect(error).toMatchObject({ loop: 'asker', step: 'q' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    'refuses a Loop whose replay from the journal diverges',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('diverging-replay')

        expect(error).toBeInstanceOf(ReplayDiverged)
        expect(error).toMatchObject({ loop: 'drifter', first: ['q1'], replay: ['q2'] })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.live(
    'refuses dependencies the lockfile does not pin',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fixture('packages', 'greeting')

        yield* fs.writeFileString(
          `${directory}/package.json`,
          '{ "name": "greeting-package", "dependencies": { "shout": "file:./vendor/shout", "left-pad": "1.3.0" } }'
        )

        expect(yield* Effect.flip(buildKit(directory))).toBeInstanceOf(DependencyInstallFailed)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )
})
