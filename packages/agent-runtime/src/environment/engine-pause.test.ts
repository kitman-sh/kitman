import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as TestClock from 'effect/testing/TestClock'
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

const notAsked = Effect.die('the Engine lists its Environments')

describe('an Engine that pauses', () => {
  it.effect('does work only while no Environment was made, runs or is paused', () =>
    Effect.gen(function* () {
      const { engine, memory, whileNoneRuns } = yield* opened
      const work = whileNoneRuns(Effect.succeed('worked'), notAsked)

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

  it.effect('says when nothing but a spare is there or on its way, which is work once a program has it', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const real = Context.get(yield* Layer.build(memory.layer), Engine)
      const booted = yield* Deferred.make<void>()

      const { engine, whileNoneRuns } = pausableEngine({
        ...real,
        start: id => Effect.andThen(Deferred.await(booted), real.start(id))
      })

      const work = whileNoneRuns(Effect.succeed('worked'), notAsked)
      const onlySpare = { done: false, running: [], onlySpare: true }

      const spare = yield* engine.create({ ...spec, work: { kind: 'spare' } })
      expect(yield* work).toEqual(onlySpare)

      const starting = yield* Effect.forkChild(engine.start(spare.id), { startImmediately: true })
      expect(yield* work).toEqual(onlySpare)
      yield* Deferred.succeed(booted, undefined)
      yield* Fiber.join(starting)

      const other = yield* engine.create(spec)
      expect(yield* work).toEqual({ done: false, running: [other] })
      yield* engine.remove(other.id)

      const program = { kind: 'program', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: undefined } as const
      yield* engine.assign(spare.id, program)
      expect(yield* work).toMatchObject({ done: false, running: [{ work: program }] })
      expect(yield* work).not.toHaveProperty('onlySpare')

      yield* engine.remove(spare.id)
      expect(yield* work).toEqual({ done: true, value: 'worked' })
    })
  )

  it.effect('holds a new Environment back until the work is done, also when it fails', () =>
    Effect.gen(function* () {
      const { engine, whileNoneRuns } = yield* opened
      const finish = yield* Deferred.make<void, string>()

      const working = yield* Effect.forkChild(Effect.flip(whileNoneRuns(Deferred.await(finish), notAsked)), {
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

  it.effect('holds back one that starts from a snapshot until the work is done', () =>
    Effect.gen(function* () {
      const { engine, whilePaused } = yield* opened
      const { id } = yield* engine.create(spec)
      yield* engine.start(id)
      yield* engine.save(id, '/snapshot')
      yield* engine.remove(id)
      const finish = yield* Deferred.make<void>()

      const working = yield* Effect.forkChild(whilePaused(Deferred.await(finish)), { startImmediately: true })

      const restoring = yield* Effect.forkChild(
        engine.restore('/snapshot', { runnerId: spec.runnerId, work: spec.work }),
        { startImmediately: true }
      )

      yield* Effect.yieldNow
      expect(yield* engine.list({})).toEqual([])

      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(working)
      expect(yield* Fiber.join(restoring)).toMatchObject({ state: 'created' })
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

      expect(yield* whileNoneRuns(Effect.succeed('worked'), notAsked)).toEqual({ done: false, running: [] })

      yield* Deferred.succeed(made, undefined)
      yield* Fiber.join(making)
    })
  )

  it.effect('pauses for one work at a time, and says what is on its way meanwhile', () =>
    Effect.gen(function* () {
      const { engine, launching, whilePaused } = yield* opened
      const finish = yield* Deferred.make<void>()
      const did: string[] = []

      const work = (name: string, until: Effect.Effect<void>) =>
        Effect.forkChild(
          whilePaused(
            Effect.andThen(
              until,
              Effect.sync(() => did.push(name))
            )
          ),
          {
            startImmediately: true
          }
        )

      const first = yield* work('first', Deferred.await(finish))
      const second = yield* work('second', Effect.void)
      const making = yield* Effect.forkChild(engine.create(spec), { startImmediately: true })
      yield* Effect.yieldNow
      expect(did).toEqual([])
      // It is held back, so nothing uses the Engine.
      expect(launching()).toEqual([])

      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      yield* Fiber.join(making)
      expect(did).toEqual(['first', 'second'])
      expect(launching()).toEqual([])
    })
  )

  it.effect('does work without an answer of the Engine only when no VM runs and none was paused', () =>
    Effect.gen(function* () {
      const { engine, memory, whileNoneRuns } = yield* opened

      /** What comes of work while the Engine is stopped, in which it is asked for a minute. */
      const unanswered = (vmsRun: Effect.Effect<boolean, string>) =>
        Effect.gen(function* () {
          yield* memory.stopService
          const working = yield* Effect.forkChild(Effect.exit(whileNoneRuns(Effect.succeed('worked'), vmsRun)))
          yield* TestClock.adjust('2 minutes')
          const exit = yield* Fiber.join(working)
          yield* memory.startService

          return exit
        })

      const worked = Exit.succeed({ done: true, value: 'worked' })
      const unknown = Exit.fail(expect.any(EngineUnavailable))

      expect(yield* unanswered(Effect.succeed(false))).toEqual(worked)
      expect(yield* unanswered(Effect.succeed(true))).toEqual(unknown)
      expect(yield* unanswered(Effect.fail('unreadable'))).toEqual(unknown)

      const { id } = yield* engine.create(spec)
      yield* engine.start(id)
      yield* engine.pause(id)
      yield* whileNoneRuns(Effect.void, notAsked)
      expect(yield* unanswered(Effect.succeed(false))).toEqual(unknown)
    })
  )
})
