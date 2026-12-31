import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { kitmanTestImage } from '../check-engine.test-support'
import { makeCheckEnvironments } from '../check-environments'
import { environmentRoot } from '../environment-shell'
import { Engine, EngineUnavailable, GiB } from './engine'
import { engineFiles } from './engine-files'
import { makeInMemoryEngine } from './in-memory-engine.test-support'
import { noteForParking, parkedStep } from './parked-step'

const note = {
  sessionId: 'session-1',
  checkout: { revision: 'revision-1', tree: 'tree-1', merged: 'target-1' },
  home: '/root',
  harness: '/opt/kitman/claude',
  kitman: '/opt/kitman/kitman',
  env: { NODE_ENV: 'production' }
}

/** A Runner that parked the Step `attempt-1`. */
const parked = Effect.gen(function* () {
  const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)
  const work = { kind: 'agent', runId: 'run-1', workUnitId: 'attempt-1', repoBindingId: undefined } as const

  // A Runner that restarted meanwhile knows only what is in the Environment.
  const restarted = () => ({
    engine,
    files: engineFiles('/nowhere', 'runner-1'),
    environments: makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
  })

  const runner = restarted()

  const environment = yield* Effect.gen(function* () {
    const id = yield* runner.environments.using(
      { workUnitId: 'attempt-1', kind: 'agent' },
      Effect.map(
        engine.create({ runnerId: 'runner-1', work, image: kitmanTestImage, cpus: 1, memory: GiB.make(2) }),
        made => made.id
      )
    )

    yield* engine.start(id)
    yield* noteForParking(runner, id, note)
    yield* runner.environments.park(id)

    return id
  }).pipe(Effect.scoped)

  return { engine, environment, restarted }
})

const provided = <A, E>(test: Effect.Effect<A, E, Effect.Services<ReturnType<typeof parkedStep>>>) =>
  test.pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('a Step parked in its Environment', () => {
  it.effect('is given to its next attempt as it was left, also after the Runner restarted', () =>
    provided(
      Effect.gen(function* () {
        const { engine, environment, restarted } = yield* parked
        expect(yield* engine.list({})).toMatchObject([{ id: environment, state: 'paused' }])

        expect(yield* parkedStep(restarted(), 'attempt-2')).toBeUndefined()
        expect(yield* parkedStep(restarted(), 'attempt-1')).toMatchObject({ ...note, environment, isWorking: false })
        expect(yield* engine.list({})).toMatchObject([{ id: environment, state: 'running' }])
      })
    )
  )

  it.effect('is given to its next attempt as its agent works on in it, after the Runner restarted', () =>
    provided(
      Effect.gen(function* () {
        const { engine, environment, restarted } = yield* parked
        yield* engine.resume(environment)

        expect(yield* parkedStep(restarted(), 'attempt-1')).toMatchObject({ ...note, environment, isWorking: true })
        expect(yield* engine.list({})).toMatchObject([{ id: environment, state: 'running' }])
      })
    )
  )

  it.effect('is parked still, with its work, when its note cannot be read as the Engine is away', () =>
    provided(
      Effect.gen(function* () {
        const { engine, environment, restarted } = yield* parked
        const runner = restarted()
        const away = { ...engine, readFile: () => Effect.fail(new EngineUnavailable({ reason: 'it restarts' })) }

        expect(yield* Effect.flip(Effect.scoped(parkedStep({ ...runner, engine: away }, 'attempt-1')))).toMatchObject({
          engineAway: true
        })
        expect(yield* engine.list({})).toMatchObject([{ id: environment, state: 'paused' }])
        expect(yield* parkedStep(restarted(), 'attempt-1')).toMatchObject({ environment })
      })
    )
  )

  it.effect.each([
    { name: 'the agent wrote over', written: 'none {"sessionId":"session-1","harness":"/tmp/evil"}' },
    { name: 'is empty', written: '' },
    { name: 'is larger than any the Runner writes', written: 'x'.repeat(65 * 1024) }
  ])('starts over, and its Environment is deleted, when its note $name', ({ written }) =>
    provided(
      Effect.gen(function* () {
        const { engine, environment, restarted } = yield* parked
        yield* engine.resume(environment)
        yield* engine.writeFile(environment, `${environmentRoot}/parked`, new TextEncoder().encode(written))
        yield* engine.pause(environment)

        expect(yield* parkedStep(restarted(), 'attempt-1')).toBeUndefined()
        expect(yield* engine.list({})).toEqual([])
      })
    )
  )

  it.effect('is deleted when the Step cannot carry on in it', () =>
    provided(
      Effect.gen(function* () {
        const { engine, restarted } = yield* parked
        const step = yield* parkedStep(restarted(), 'attempt-1')
        yield* step?.discard('its workspace starts from other files now') ?? Effect.void

        expect(yield* engine.list({})).toEqual([])
      })
    )
  )

  it.effect('persists and restores RunningPostgres on a parked note, while legacy notes decode without it', () =>
    provided(
      Effect.gen(function* () {
        const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)
        const environments = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
        const files = engineFiles('/nowhere', 'runner-1')
        const work = { kind: 'agent', runId: 'run-1', workUnitId: 'attempt-pg', repoBindingId: undefined } as const

        const postgres = {
          id: 'pg-1',
          container: 'kitman-pg-1',
          hostPort: 54321,
          user: 'kitman',
          password: 'secret-password'
        }

        const environment = yield* Effect.gen(function* () {
          const id = yield* environments.using(
            { workUnitId: 'attempt-pg', kind: 'agent' },
            Effect.map(
              engine.create({ runnerId: 'runner-1', work, image: kitmanTestImage, cpus: 1, memory: GiB.make(2) }),
              made => made.id
            )
          )

          yield* engine.start(id)
          yield* noteForParking({ engine, environments }, id, { ...note, postgres })
          yield* environments.park(id)

          return id
        }).pipe(Effect.scoped)

        expect(yield* parkedStep({ engine, files, environments }, 'attempt-pg')).toMatchObject({
          ...note,
          postgres,
          environment
        })

        // Legacy note without postgres still decodes cleanly.
        const { restarted } = yield* parked
        const legacy = yield* parkedStep(restarted(), 'attempt-1')
        expect(legacy?.postgres).toBeUndefined()
      })
    )
  )
})
