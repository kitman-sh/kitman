import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import { Engine, EngineUnavailable, EnvironmentImage, GiB } from './engine'
import { pausableEngine } from './engine-pause'
import { makeInMemoryEngine } from './in-memory-engine.test-support'

const spec = {
  runnerId: 'runner-1',
  work: { kind: 'other' },
  image: EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`),
  cpus: 1,
  memory: GiB.make(1)
} as const

const opened = Effect.gen(function* () {
  const memory = makeInMemoryEngine()

  return { memory, ...pausableEngine(Context.get(yield* Layer.build(memory.layer), Engine)) }
})

describe('an Engine that pauses', () => {
  it.effect('does work only while no Environment was made, runs or is paused', () =>
    Effect.gen(function* () {
      const { engine, memory, whileNoneRuns } = yield* opened
      const work = whileNoneRuns(Effect.succeed('worked'))

      expect(yield* work).toEqual({ done: true, value: 'worked' })

      const environment = yield* engine.create(spec)
      expect(yield* work).toEqual({ done: false, running: [environment] })

      yield* engine.start(environment.id)
      expect(yield* work).toMatchObject({ done: false, running: [{ state: 'running' }] })

      yield* engine.pause(environment.id)
      expect(yield* work).toMatchObject({ done: false, running: [{ state: 'paused' }] })

      yield* memory.kill(environment.id)
      expect(yield* work).toEqual({ done: true, value: 'worked' })
    })
  )

  it.effect('holds a new Environment back until the work is done, also when it fails', () =>
    Effect.gen(function* () {
      const { engine, whileNoneRuns } = yield* opened
      const finish = yield* Deferred.make<void, string>()

      const working = yield* Effect.forkChild(Effect.flip(whileNoneRuns(Deferred.await(finish))), {
        startImmediately: true
      })

      const making = yield* Effect.forkChild(engine.create(spec), { startImmediately: true })

      yield* Effect.yieldNow
      expect(yield* engine.list({})).toEqual([])

      yield* Deferred.fail(finish, 'it broke')

      expect(yield* Fiber.join(working)).toBe('it broke')
      expect(yield* Fiber.join(making)).toMatchObject({ state: 'created' })
    })
  )

  it.effect('does work while the Engine is away only when none of its VMs may run', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const real = Context.get(yield* Layer.build(memory.layer), Engine)
      const away = { ...real, list: () => Effect.fail(new EngineUnavailable({ reason: 'it is stopped' })) }
      const none = pausableEngine(away, Effect.succeed(false))

      expect(yield* none.whileNoneRuns(Effect.succeed('worked'))).toEqual({ done: true, value: 'worked' })
      expect(yield* Effect.flip(pausableEngine(away).whileNoneRuns(Effect.succeed('worked')))).toMatchObject({
        reason: 'it is stopped'
      })
    })
  )

  it.effect('does no work while an Environment is being made that the Engine does not list yet', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const made = yield* Deferred.make<void>()
      const real = Context.get(yield* Layer.build(memory.layer), Engine)

      const { engine, whileNoneRuns } = pausableEngine({
        ...real,
        create: given => Effect.andThen(Deferred.await(made), real.create(given))
      })

      const making = yield* Effect.forkChild(engine.create(spec), { startImmediately: true })

      expect(yield* whileNoneRuns(Effect.succeed('worked'))).toEqual({ done: false, running: [] })

      yield* Deferred.succeed(made, undefined)
      yield* Fiber.join(making)
    })
  )
})
