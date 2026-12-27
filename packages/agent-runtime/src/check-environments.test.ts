import { describe, expect, it } from '@effect/vitest'
import type { WorkUnitHold } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { makeCheckEnvironments } from './check-environments'
import { Engine, EnvironmentImage, GiB } from './environment/engine'
import { makeInMemoryEngine } from './environment/in-memory-engine.test-support'

const minutes = (count: number) => count * 60_000

const left = Effect.gen(function* () {
  const engine = Context.get(yield* Layer.build(makeInMemoryEngine().layer), Engine)

  const make = (workUnitId: string, runnerId = 'runner-1', kind: 'check' | 'agent' = 'check') =>
    Effect.map(
      engine.create({
        runnerId,
        work: { kind, runId: 'run-1', workUnitId, repoBindingId: 'repo-1' },
        image: EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`),
        cpus: 1,
        memory: GiB.make(2)
      }),
      ({ id }) => id
    )

  return {
    make,
    environments: makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' }),
    units: Effect.map(engine.list({}), found => found.map(({ work }) => work.workUnitId))
  }
})

describe("a Runner's check Environments", () => {
  it.effect('are deleted once no Runner will carry on in them', () =>
    Effect.gen(function* () {
      const { make, environments, units } = yield* left

      const holds: readonly WorkUnitHold[] = [
        { workUnitId: 'settled', state: 'settled' },
        { workUnitId: 'elsewhere', state: 'held_elsewhere' },
        { workUnitId: 'given-up', state: 'unclaimed', unclaimedMillis: minutes(30) },
        { workUnitId: 'waiting', state: 'unclaimed', unclaimedMillis: minutes(29) },
        { workUnitId: 'held', state: 'held' }
      ]

      yield* Effect.forEach([...holds.map(({ workUnitId }) => workUnitId), 'gone'], unit => make(unit))
      yield* make('of-another', 'runner-2')
      yield* make('an-agent', 'runner-1', 'agent')
      yield* environments.sweep(() => Effect.succeed(holds))

      expect(yield* units).toEqual(['waiting', 'held', 'of-another', 'an-agent'])
    }).pipe(Effect.scoped)
  )

  it.effect('are kept while a Verification uses them, also one that began during the sweep', () =>
    Effect.gen(function* () {
      const { make, environments, units } = yield* left
      yield* environments.using('used', make('used'))
      const idle = yield* make('taken-up')

      yield* environments.sweep(() =>
        Effect.as(environments.using('taken-up', Effect.succeed(idle)), [{ workUnitId: 'taken-up', state: 'settled' }])
      )

      expect(yield* units).toEqual(['used', 'taken-up'])
    }).pipe(Effect.scoped)
  )

  it.effect(
    'are kept from when an attempt finds what another left, and taken up by none once a sweep deletes them',
    () =>
      Effect.gen(function* () {
        const { make, environments, units } = yield* left
        const settled = (workUnitId: string) => Effect.succeed([{ workUnitId, state: 'settled' as const }])
        const found = yield* make('found')

        expect(yield* environments.leftBy('found')).toMatchObject([{ id: found }])
        yield* environments.sweep(() => settled('found'))
        expect(yield* units).toEqual(['found'])

        yield* environments.remove(found)
        const swept = yield* make('swept')
        yield* environments.sweep(() => settled('swept'))
        expect(yield* environments.leftBy('swept')).toEqual([])
        expect(swept).not.toBe(found)
      }).pipe(Effect.scoped)
  )

  it.effect('have notes only their Runner can write, each for one Environment', () =>
    Effect.gen(function* () {
      const { environments } = yield* left
      const note = environments.sign('environment-1', 'what ran')

      expect(environments.signed('environment-1', note)).toBe('what ran')
      expect(environments.signed('environment-2', note)).toBeUndefined()
      expect(environments.signed('environment-1', note.replace('what', 'more'))).toBeUndefined()
      expect(environments.signed('environment-1', 'what ran')).toBeUndefined()
      expect(environments.signed('environment-1', '')).toBeUndefined()
    }).pipe(Effect.scoped)
  )

  it.effect('are all kept while Kitman does not say who holds their work', () =>
    Effect.gen(function* () {
      const { make, environments, units } = yield* left
      yield* make('unit-1')
      yield* Effect.flip(environments.sweep(() => Effect.fail('away')))

      expect(yield* units).toEqual(['unit-1'])
    }).pipe(Effect.scoped)
  )
})
