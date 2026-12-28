import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Stream from 'effect/Stream'
import * as TestClock from 'effect/testing/TestClock'
import { CommandEvent, type CommandExit, Engine, EnvironmentImage, type EnvironmentSpec, GiB } from './engine'
import { EngineUnderTest, engineSuite, suiteCommands } from './engine-suite.test-support'
import { type InMemoryCommand, makeInMemoryEngine } from './in-memory-engine.test-support'

const answersAsAShell = ({ command, cwd, env, print }: InMemoryCommand): Effect.Effect<CommandExit> => {
  const prints = (text: string, exit: CommandExit) => Effect.as(print(text), exit)

  switch (command) {
    case suiteCommands.fails:
      return prints('out\nerr\n', { exitCode: 3 })
    case suiteCommands.killed:
      return prints('before\n', { exitCode: 137, signal: 'SIGKILL' })
    case suiteCommands.terminated:
      return prints('', { exitCode: 143, signal: 'SIGTERM' })
    case suiteCommands.where:
      return prints(`${cwd}\n${env?.['GREETING']}\n`, { exitCode: 0 })
    case suiteCommands.missing:
      return prints('not found\n', { exitCode: 127 })
    case suiteCommands.large:
      return prints('\0'.repeat(3_000_000), { exitCode: 0 })
    case suiteCommands.slow:
      return Effect.forEach([1, 2, 3, 4, 5, 6], line => Effect.andThen(print(`line ${line}\n`), Effect.sleep(5))).pipe(
        Effect.as({ exitCode: 7 })
      )
    default:
      return Effect.never
  }
}

const image = EnvironmentImage.make(`registry.test/image@sha256:${'0'.repeat(64)}`)

const inMemory = Layer.unwrap(
  Effect.sync(() => {
    const fake = makeInMemoryEngine({ run: answersAsAShell })

    return Layer.merge(
      fake.layer,
      Layer.succeed(EngineUnderTest, {
        image,
        snapshots: '/snapshots',
        kill: fake.kill,
        restart: Effect.gen(function* () {
          yield* fake.stopService
          yield* Effect.forkDetach(Effect.delay(fake.startService, 20))
        })
      })
    )
  })
)

engineSuite('the in-memory Engine', inMemory)

const spec: EnvironmentSpec = {
  runnerId: 'runner-1',
  work: { kind: 'agent', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: undefined },
  image,
  cpus: 2,
  memory: GiB.make(4)
}

describe('the in-memory Engine', () => {
  it.effect('fails with EngineUnavailable once it has been stopped for a minute, and works again once started', () => {
    const fake = makeInMemoryEngine()

    return Effect.gen(function* () {
      const engine = yield* Engine
      const { id } = yield* engine.create(spec)
      yield* engine.start(id)
      yield* fake.stopService
      const failing = yield* Effect.forkChild(Effect.flip(engine.sample(id)))
      yield* TestClock.adjust('59 seconds')
      expect(failing.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust('1 second')
      expect((yield* Fiber.join(failing))._tag).toBe('EngineUnavailable')

      yield* fake.startService
      yield* fake.setUsage(id, { cpuMillis: 5, memoryMib: 6 })
      expect(yield* engine.sample(id)).toEqual({ cpuMillis: 5, pausedCpuMillis: 0, memoryMib: 6 })

      const events = yield* Stream.runCollect(
        engine.follow(yield* engine.run(id, { command: ['true'], name: 'setup' }))
      )

      expect(events).toEqual([CommandEvent.Exited({ exit: { exitCode: 0 } })])
      expect(fake.ran).toMatchObject([{ environment: id, command: ['true'], name: 'setup' }])
      expect(fake.spec(id)).toEqual(spec)
    }).pipe(Effect.provide(fake.layer))
  })
})

describe('EnvironmentSpec', () => {
  it('takes memory only in whole GiB', () => {
    // @ts-expect-error: a number of MiB is not a number of GiB.
    const mebibytes: EnvironmentSpec = { ...spec, memory: 4096 }
    // @ts-expect-error: there is no field for MiB.
    const named: EnvironmentSpec = { ...spec, memoryMb: 4096 }

    expect([mebibytes, named]).toHaveLength(2)
    expect(() => GiB.make(3.25)).toThrow('Schema validation failed')
    expect(() => GiB.make(4096)).toThrow('Schema validation failed')
  })

  it('takes an image only by its digest, or as an archive', () => {
    // @ts-expect-error: a string is not known to name a digest.
    const tagged: EnvironmentSpec = { ...spec, image: 'debian:stable' }

    expect(tagged.image).toBe('debian:stable')
    expect(() => EnvironmentImage.make('debian:stable')).toThrow('Schema validation failed')
    expect(() => EnvironmentImage.make('images/environment.tar')).toThrow('Schema validation failed')
    expect(EnvironmentImage.make('/images/environment.tar')).toBe('/images/environment.tar')
  })

  it('is refused without its kind of work', () => {
    // @ts-expect-error: `kind` is missing.
    const kindless: EnvironmentSpec = { ...spec, work: { runId: 'run-1', workUnitId: 'unit-1', repoBindingId: 'b' } }
    // @ts-expect-error: `work` is missing.
    const workless: EnvironmentSpec = { runnerId: 'runner-1', image, cpus: 2, memory: GiB.make(4) }
    // @ts-expect-error: only `other` goes without a Run, a Work Unit and a RepoBinding.
    const bare: EnvironmentSpec = { ...spec, work: { kind: 'check' } }

    expect([kindless, workless, bare]).toHaveLength(3)
  })
})
