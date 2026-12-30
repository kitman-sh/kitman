import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { kitmanTestImage } from '../check-engine.test-support'
import { makeCheckEnvironments } from '../check-environments'
import { environmentRoot } from '../environment-shell'
import type { MountedLogin } from '../runner-logins'
import { Engine, EngineUnavailable, GiB } from './engine'
import { engineFiles } from './engine-files'
import { makeInMemoryEngine } from './in-memory-engine.test-support'
import { noteForParking, parkedStep } from './parked-step'

const note = {
  sessionId: 'session-1',
  checkout: { revision: 'revision-1', tree: 'tree-1' },
  home: '/root',
  harness: '/opt/kitman/claude',
  kitman: '/opt/kitman/kitman',
  env: { NODE_ENV: 'production' }
}

const signedInWith = (kind: MountedLogin['kind']) => ({
  login: Effect.succeed({ kind, directory: '/nowhere/claude', file: '.credentials.json' })
})

/** A Runner that parked the Step `attempt-1`, whose Environment has a login of kind `login` mounted. */
const parkedWith = (login?: MountedLogin['kind']) =>
  Effect.gen(function* () {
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
      yield* noteForParking(runner, id, { ...note, ...(login === undefined ? undefined : { login }) })
      yield* runner.environments.park(id)

      return id
    }).pipe(Effect.scoped)

    return { engine, environment, restarted }
  })

const parked = parkedWith()

const provided = <A, E>(test: Effect.Effect<A, E, Effect.Services<ReturnType<typeof parkedStep>>>) =>
  test.pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('a Step parked in its Environment', () => {
  it.effect('is given to its next attempt as it was left, also after the Runner restarted', () =>
    provided(
      Effect.gen(function* () {
        const { engine, environment, restarted } = yield* parked
        expect(yield* engine.list({})).toMatchObject([{ id: environment, state: 'paused' }])

        expect(yield* parkedStep(restarted(), 'attempt-2')).toBeUndefined()
        expect(yield* parkedStep(restarted(), 'attempt-1')).toMatchObject({ ...note, environment })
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

  it.effect.each([
    { was: undefined, wayIn: 'subscription' as const, now: 'normal' as const, carriesOn: false },
    { was: 'normal' as const, wayIn: 'api_key' as const, now: 'normal' as const, carriesOn: false },
    { was: 'setup_token' as const, wayIn: 'subscription' as const, now: 'normal' as const, carriesOn: false },
    { was: 'normal' as const, wayIn: 'subscription' as const, now: 'normal' as const, carriesOn: true }
  ])('with login $was carries on with way in $wayIn and login $now: $carriesOn', ({ was, wayIn, now, carriesOn }) =>
    provided(
      Effect.gen(function* () {
        const { engine, restarted } = yield* parkedWith(was)
        const step = yield* parkedStep({ ...restarted(), ...signedInWith(now) }, 'attempt-1', wayIn)

        expect(step !== undefined).toBe(carriesOn)
        expect(yield* engine.list({})).toHaveLength(carriesOn ? 1 : 0)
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
})
