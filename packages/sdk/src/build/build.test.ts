import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { digestSha256 } from '@kitman/core/crypto'
import { KitDeclarations } from '@kitman/core/kit-declarations'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CheckFailed, ReplayDiverged, StepNamedTwice } from '../loop/check'
import { ManifestInvalid } from '../loop/define'
import { StepDefinedTwice } from '../loop/step'
import { fixture, kitBuildTimeout, runBundle, sdk } from './build.test-support'
import { buildKit, DependencyInstallFailed } from './index'
import { AgentUndeclared, FreeTextCompared } from './outline'

const buildError = (name: string) => Effect.flip(Effect.flatMap(fixture('packages', name), buildKit))

describe('buildKit', () => {
  it.live(
    'bundles a Kit with an npm dependency into one module that runs its Loop with bun and reads NODE_ENV at runtime',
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
          outcome: { status: 'completed', output: { greeting: 'HELLO ADA!', mode: 'development' } }
        })

        for (const { headers } of calls)
          expect(headers).toMatchObject({
            authorization: 'Bearer program-credential',
            'x-kitman-runner-id': 'runner-1',
            'x-kitman-rpc-protocol': '5'
          })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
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
    kitBuildTimeout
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
    kitBuildTimeout
  )

  it.live(
    'refuses a Loop whose check fails',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('failing-check')

        expect(error).toBeInstanceOf(CheckFailed)
        expect(error).toMatchObject({ loop: 'broken', check: 'runs' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses a Loop whose declared goal is blank, naming the Loop in its message',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('blank-intent')

        expect(error).toBeInstanceOf(ManifestInvalid)
        expect(error.message).toBe('Loop "release": intent goal must not be blank')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses a Loop that names a Step twice',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('duplicate-step')

        expect(error).toBeInstanceOf(StepNamedTwice)
        expect(error).toMatchObject({ loop: 'asker', step: 'q' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    "lists the Kit's defined Steps with their payload, results and errors, and runs a check that visits one three times",
    () =>
      Effect.gen(function* () {
        const built = yield* Effect.flatMap(fixture('packages', 'defined-steps'), buildKit)

        expect(yield* Schema.decodeEffect(KitDeclarations)(built.declarations)).toEqual(built.declarations)
        expect(built.declarations.steps?.map(step => step.name)).toEqual(['green'])
        expect(built.declarations.loops[0]?.outline?.[0]).toMatchObject({
          kind: 'repeat',
          label: 'for (let round = 0; round < 3; round++)',
          nodes: [
            {
              kind: 'step',
              step: 'green',
              defined: true,
              outline: [
                { kind: 'step', step: 'waitFor', at: 'steps/green.ts:18' },
                { kind: 'branch' },
                { kind: 'end', statuses: ['Green'] }
              ],
              at: 'kitman.config.ts:20'
            }
          ]
        })
        expect(built.declarations.steps?.[0]).toMatchObject({
          payload: { properties: { changeRequest: { type: 'string', description: 'The ChangeRequest to wait for' } } },
          success: { $ref: '#/$defs/GreenEncoded' },
          error: { $ref: '#/$defs/PipelineFailedEncoded' }
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'reads the outline of a Loop whose run throws when called, through a helper in another file, the same each build',
    () =>
      Effect.gen(function* () {
        const directory = yield* fixture('packages', 'throwing-run')
        const [first, second] = yield* Effect.all([buildKit(directory), buildKit(directory)])

        expect(first.declarations.loops[0]?.outline).toEqual([
          { kind: 'step', step: 'verify', names: ['gate'], at: 'loops/gate.ts:3' },
          { kind: 'step', step: 'ask', names: ['approve'], at: 'loops/thrower.ts:25' },
          { kind: 'end', statuses: ['approved', 'rejected'], at: 'loops/thrower.ts:32' }
        ])
        expect(second.declarations.loops).toEqual(first.declarations.loops)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses an agent the Loop does not declare, naming its file and line',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('undeclared-agent')

        expect(error).toBeInstanceOf(AgentUndeclared)
        expect(error).toMatchObject({ loop: 'fix', agent: 'fixer', at: 'kitman.config.ts:14' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses a Loop that compares a free-text answer to a fixed string, naming its file and line',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('free-text-compared')

        expect(error).toBeInstanceOf(FreeTextCompared)
        expect(error).toMatchObject({
          at: 'kitman.config.ts:22',
          comparison: "answer.text.trim().toLowerCase() === 'approve'"
        })
        expect(error.message).toContain('A Loop never branches on words')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses two defined Steps with one name, naming the module of each',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('step-defined-twice')

        expect(error).toBeInstanceOf(StepDefinedTwice)
        expect(error).toMatchObject({ step: 'green', first: 'steps/a.ts', second: 'steps/b.ts' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
  )

  it.live(
    'refuses a Loop whose replay from the journal diverges',
    () =>
      Effect.gen(function* () {
        const error = yield* buildError('diverging-replay')

        expect(error).toBeInstanceOf(ReplayDiverged)
        expect(error).toMatchObject({ loop: 'drifter', first: ['q1'], replay: ['q2'] })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    kitBuildTimeout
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
    kitBuildTimeout
  )
})
