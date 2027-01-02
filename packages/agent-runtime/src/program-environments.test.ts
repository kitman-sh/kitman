import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Scope from 'effect/Scope'
import * as TestClock from 'effect/testing/TestClock'
import { EngineRefused, type EngineValue } from './environment/engine'
import { programEngine } from './program-environments.test-support'

const network = { allowed: ['kitman.test'], blocked: [] }

const work = (id: string) => ({ runId: `run-${id}`, workUnitId: id })

/** The programs' Environments of a Runner that keeps a spare while a test wants one. */
const keepingSpare = (on?: (engine: EngineValue) => EngineValue) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { engine, memory, made, process } = yield* programEngine(on === undefined ? {} : { on })
    const { programs, environments } = yield* process
    const bundle = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-bundle-' })}/bundle.js`
    yield* fs.writeFileString(bundle, 'the Loop')
    /** `looks` counts how often it was asked whether a spare is wanted. */
    const machine = { isWanted: true, fits: true, looks: 0 }

    const keeping = yield* Effect.forkScoped(
      programs.keepSpare({
        isWanted: () => {
          machine.looks += 1

          return machine.isWanted
        },
        fits: Effect.sync(() => machine.fits)
      })
    )

    const kinds = Effect.map(engine.list({}), found => found.map(({ work: { kind }, state }) => `${kind} ${state}`))

    /** Waits until the Engine lists `expected`: what makes an Environment also uses the disk. */
    const lists = (...expected: readonly string[]) =>
      TestClock.withLive(
        Effect.andThen(Effect.sleep('5 millis'), kinds).pipe(
          Effect.repeat({ until: found => found.toSorted().join() === expected.toSorted().join() }),
          Effect.timeout('5 seconds')
        )
      )

    const begin = (id: string) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const environment = yield* programs.forProgram(work(id), network, bundle).pipe(Scope.provide(scope))

        return { ...environment, end: Scope.close(scope, Exit.void) }
      })

    return { engine, memory, made, programs, environments, machine, keeping, kinds, lists, begin }
  })

const test = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('the spare Environment of a shared Runner', () => {
  it.effect('goes to one program, which alone it reaches the network of, and another is started after it', () =>
    test(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { memory, made, lists, begin, engine } = yield* keepingSpare()
        yield* lists('spare running')
        const [spare] = yield* engine.list({})
        expect(memory.spec(spare?.id ?? '')?.network).toBeUndefined()

        const first = yield* begin('first')
        expect(first.id).toBe(spare?.id)
        expect(memory.spec(first.id)?.network).toEqual(network)
        yield* lists('program running', 'spare running')

        const second = yield* begin('second')
        expect(second.id).not.toBe(first.id)

        const bundles = memory.spec(second.id)?.mounts?.find(({ target }) => target === '/opt/kitman-program')
        expect(yield* fs.readFileString(`${bundles?.source}/loop.js`)).toBe('the Loop')
        yield* lists('program running', 'program running', 'spare running')

        yield* first.end
        yield* second.end
        yield* lists('spare running')
        expect(made).toHaveLength(3)
      })
    )
  )

  it.effect('is not waited for: a program claimed without one gets an Environment made for it', () =>
    test(
      Effect.gen(function* () {
        const { machine, programs, begin, kinds, lists } = yield* keepingSpare()
        yield* lists('spare running')
        machine.isWanted = false
        yield* programs.lookAgain
        yield* lists()

        const program = yield* begin('first')
        expect(yield* kinds).toEqual(['program running'])
        yield* program.end
      })
    )
  )

  it.effect('is left for another by a program that is expected to need more than it has', () =>
    test(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { made, programs, lists } = yield* keepingSpare()
        yield* lists('spare running')
        const bundle = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-bundle-' })}/bundle.js`
        yield* fs.writeFileString(bundle, 'the Loop')

        expect(yield* programs.forProgram(work('first'), network, bundle, 2048)).toMatchObject({ memoryMib: 2048 })
        yield* lists('program running', 'spare running')
        expect(made.map(({ memory }) => memory)).toEqual([1, 2])
      })
    )
  )

  it.effect('is passed over once its VM has ended, for one made anew, and no Work Unit lost it', () =>
    test(
      Effect.gen(function* () {
        const { engine, environments, memory, lists, begin } = yield* keepingSpare()
        yield* lists('spare running')
        const [spare] = yield* engine.list({})
        yield* memory.kill(spare?.id ?? '')

        const program = yield* begin('first')
        expect(program.id).not.toBe(spare?.id)
        yield* lists('program running', 'spare running')
        yield* program.end

        const told: unknown[] = []
        yield* environments.report(ends => Effect.sync(() => void told.push(...ends)))
        expect(told).toMatchObject([{ environment: program.id, workUnitId: 'first', end: 'ended' }])
      })
    )
  )

  it.effect('is replaced within 10 seconds when its VM ends while nothing uses it', () =>
    test(
      Effect.gen(function* () {
        const { engine, memory, lists } = yield* keepingSpare()
        yield* lists('spare running')
        const [spare] = yield* engine.list({})
        yield* memory.kill(spare?.id ?? '')
        yield* TestClock.adjust('10 seconds')
        yield* lists('spare running')
        expect((yield* engine.list({}))[0]?.id).not.toBe(spare?.id)
      })
    )
  )

  it.effect('is made only once there is room for it, and stays gone while it is withheld', () =>
    test(
      Effect.gen(function* () {
        const { machine, programs, lists, kinds, made } = yield* keepingSpare()
        yield* lists('spare running')
        machine.fits = false
        expect(yield* programs.withdraw).toBe(true)
        expect(yield* kinds).toEqual([])
        expect(yield* programs.withdraw).toBe(false)
        yield* TestClock.adjust('30 seconds')
        expect(yield* kinds).toEqual([])

        machine.fits = true
        yield* TestClock.adjust('10 seconds')
        yield* lists('spare running')
        const before = made.length

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* programs.withheld
            expect(yield* kinds).toEqual([])
            yield* TestClock.adjust('1 minute')
            expect(yield* kinds).toEqual([])
          })
        )
        expect(made).toHaveLength(before)
        yield* lists('spare running')
      })
    )
  )

  it.effect('is deleted when it is withdrawn while it still starts, and with the Runner', () =>
    test(
      Effect.gen(function* () {
        const starting = yield* Deferred.make<void>()
        let hangs = true

        const { programs, keeping, kinds, lists } = yield* keepingSpare(engine => ({
          ...engine,
          start: id =>
            Effect.suspend(() =>
              hangs ? Effect.andThen(Deferred.succeed(starting, undefined), Effect.never) : engine.start(id)
            )
        }))

        yield* Deferred.await(starting)
        expect(yield* programs.withdraw).toBe(true)
        expect(yield* kinds).toEqual([])

        hangs = false
        yield* programs.lookAgain
        yield* lists('spare running')
        yield* Fiber.interrupt(keeping)
        expect(yield* kinds).toEqual([])
      })
    )
  )

  it.effect('is tried again after a minute when it does not start', () =>
    test(
      Effect.gen(function* () {
        let tried = 0

        const { kinds, lists, machine, programs } = yield* keepingSpare(engine => ({
          ...engine,
          start: id =>
            Effect.suspend(() => {
              tried += 1

              return tried === 1
                ? Effect.fail(new EngineRefused({ operation: 'start an Environment', reason: 'no KVM' }))
                : engine.start(id)
            })
        }))

        yield* TestClock.withLive(
          Effect.andThen(Effect.sleep('5 millis'), kinds).pipe(
            Effect.repeat({ until: found => tried === 1 && found.length === 0 })
          )
        )

        /** Waits until it looks again whether a spare is due, which it does only once it is done with the last one. */
        const looked = Effect.gen(function* () {
          const { looks } = machine
          yield* programs.lookAgain
          yield* TestClock.withLive(
            Effect.sleep('5 millis').pipe(
              Effect.repeat({ until: () => machine.looks > looks }),
              Effect.timeout('30 seconds')
            )
          )
        })

        // The minute counts from when the failed one is all deleted.
        yield* looked
        yield* TestClock.adjust('50 seconds')
        yield* looked
        expect(tried).toBe(1)
        yield* TestClock.adjust('10 seconds')
        yield* lists('spare running')
      })
    )
  )
})
