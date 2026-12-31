import { describe, expect, it } from '@effect/vitest'
import { NetworkHost, type WorkUnitHold } from '@kitman/core'
import type { ReportedEnvironmentEnd } from '@kitman/core/runner-environment'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as TestClock from 'effect/testing/TestClock'
import { makeCheckEnvironments, runEnvironmentPauseTime } from './check-environments'
import {
  Engine,
  EngineRefused,
  EngineUnavailable,
  EnvironmentImage,
  type EnvironmentWork,
  GiB
} from './environment/engine'
import { CheckEnvironmentLost } from './environment-shell'
import { makeInMemoryEngine } from './environment/in-memory-engine.test-support'

const minutes = (count: number) => count * 60_000

const left = Effect.gen(function* () {
  const memory = makeInMemoryEngine()
  const engine = Context.get(yield* Layer.build(memory.layer), Engine)

  const create = (work: EnvironmentWork, runnerId = 'runner-1') =>
    Effect.map(
      engine.create({
        runnerId,
        work,
        image: EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`),
        cpus: 1,
        memory: GiB.make(2)
      }),
      ({ id }) => id
    )

  const make = (workUnitId: string, runnerId?: string, kind: 'check' | 'command' | 'agent' = 'check') =>
    create({ kind, runId: 'run-1', workUnitId, repoBindingId: 'repo-1' }, runnerId)

  return {
    create,
    engine,
    make,
    kill: memory.kill,
    spec: memory.spec,
    environments: makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' }),
    units: Effect.map(engine.list({}), found => found.map(({ work }) => work.workUnitId))
  }
})

describe("a Runner's check Environments", () => {
  it.effect('are deleted once no Runner will carry on in them', () =>
    Effect.gen(function* () {
      const { create, make, environments, units } = yield* left

      const holds: readonly WorkUnitHold[] = [
        { workUnitId: 'settled', state: 'settled' },
        { workUnitId: 'elsewhere', state: 'held_elsewhere' },
        { workUnitId: 'given-up', state: 'unclaimed', unclaimedMillis: minutes(30) },
        { workUnitId: 'waiting', state: 'unclaimed', unclaimedMillis: minutes(29) },
        { workUnitId: 'held', state: 'held' }
      ]

      yield* Effect.forEach([...holds.map(({ workUnitId }) => workUnitId), 'gone'], unit => make(unit))
      yield* make('of-another', 'runner-2')
      yield* create({ kind: 'other' })
      yield* environments.sweep(() => Effect.succeed(holds))

      expect(yield* units).toEqual(['waiting', 'held', 'of-another', undefined])
    }).pipe(Effect.scoped)
  )

  it.effect('are kept while their Runner may take again the Step whose agent works on in them', () =>
    Effect.gen(function* () {
      const { engine, make, environments, units } = yield* left

      const holds: readonly WorkUnitHold[] = [
        { workUnitId: 'elsewhere', state: 'held_elsewhere' },
        { workUnitId: 'retried', state: 'settled' },
        { workUnitId: 'waiting', state: 'unclaimed', unclaimedMillis: minutes(9) }
      ]

      yield* Effect.forEach([...holds.map(({ workUnitId }) => workUnitId), 'gone'], unit =>
        Effect.flatMap(make(unit, 'runner-1', 'agent'), engine.start)
      )
      yield* environments.sweep(() => Effect.succeed(holds))

      expect(yield* units).toEqual(['waiting'])
      expect(yield* engine.list({})).toMatchObject([{ state: 'running' }])
    }).pipe(Effect.scoped)
  )

  /** One whose agent started, and which its Runner then left as it stopped. */
  const leftAtWork = Effect.gen(function* () {
    const context = yield* left
    const { engine, environments, make } = context
    const work = { workUnitId: 'working', kind: 'agent' } as const

    const id = yield* environments
      .using(work, Effect.tap(make('working', 'runner-1', 'agent'), engine.start))
      .pipe(Effect.tap(environments.carriesOn), Effect.tap(environments.leave('working')), Effect.scoped)

    return { ...context, id }
  })

  it.effect('run on as their Runner stops once an agent started in them, and are given to its next attempt', () =>
    Effect.gen(function* () {
      const { engine, environments, id } = yield* leftAtWork

      expect(yield* engine.list({})).toMatchObject([{ id, state: 'running' }])
      expect(environments.isLeftAtWork('working')).toBe(true)
      expect(yield* environments.left).toEqual(['working'])

      const restarted = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })
      yield* restarted.left
      expect(restarted.isLeftAtWork('working')).toBe(true)

      yield* Effect.gen(function* () {
        expect(yield* environments.resumed('working')).toEqual({ id, isWorking: true })
        expect(environments.isLeftAtWork('working')).toBe(false)
        expect(yield* environments.resumed('working')).toBeUndefined()
      }).pipe(Effect.scoped)

      expect(yield* engine.list({})).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect('run on again when their Runner stops before it follows the agent in them', () =>
    Effect.gen(function* () {
      const { engine, environments, id } = yield* leftAtWork
      yield* Effect.scoped(Effect.andThen(environments.resumed('working'), environments.leave('working')))

      expect(yield* engine.list({})).toMatchObject([{ id, state: 'running' }])
    }).pipe(Effect.scoped)
  )

  it.effect('stay left at work when the Engine cannot list them for the next attempt', () =>
    Effect.gen(function* () {
      const { engine, make } = yield* left
      let isAway = false

      const environments = makeCheckEnvironments({
        engine: {
          ...engine,
          list: filter => (isAway ? Effect.fail(new EngineUnavailable({ reason: 'it restarts' })) : engine.list(filter))
        },
        runnerId: 'runner-1',
        noteKey: 'note-key'
      })

      yield* environments
        .using({ workUnitId: 'working', kind: 'agent' }, Effect.tap(make('working', 'runner-1', 'agent'), engine.start))
        .pipe(Effect.tap(environments.carriesOn), Effect.tap(environments.leave('working')), Effect.scoped)

      isAway = true
      yield* Effect.exit(Effect.scoped(environments.resumed('working')))

      expect(environments.isLeftAtWork('working')).toBe(true)
      expect(yield* engine.list({})).toMatchObject([{ state: 'running' }])
    }).pipe(Effect.scoped)
  )

  it.effect('run on while the Engine is away, and end when the attempt of the agent in them is canceled', () =>
    Effect.gen(function* () {
      const { engine, environments, id } = yield* leftAtWork
      const away = new CheckEnvironmentLost({ reason: 'the Engine is away', engineAway: true })
      yield* Effect.exit(Effect.scoped(Effect.andThen(environments.resumed('working'), Effect.fail(away))))
      expect(yield* engine.list({})).toMatchObject([{ id, state: 'running' }])
      expect(environments.isLeftAtWork('working')).toBe(true)

      yield* Effect.exit(Effect.scoped(Effect.andThen(environments.resumed('working'), Effect.interrupt)))
      expect(yield* engine.list({})).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect('are kept, paused, for an agent Step that waits on a person, until its Run settles or a day went by', () =>
    Effect.gen(function* () {
      const { engine, make, environments, units } = yield* left
      const parkedUnits = ['waiting', 'a-day', 'settled', 'elsewhere', 'gone']

      yield* Effect.forEach(parkedUnits, unit =>
        Effect.gen(function* () {
          const work = { workUnitId: unit, kind: 'agent' } as const
          const id = yield* environments.using(work, Effect.tap(make(unit, 'runner-1', 'agent'), engine.start))
          yield* environments.park(id)
        }).pipe(Effect.scoped)
      )

      expect((yield* engine.list({})).map(({ state }) => state)).toEqual(parkedUnits.map(() => 'paused'))

      yield* environments.sweep(() =>
        Effect.succeed([
          { workUnitId: 'waiting', state: 'unclaimed', unclaimedMillis: minutes(24 * 60 - 1) },
          { workUnitId: 'a-day', state: 'unclaimed', unclaimedMillis: minutes(24 * 60) },
          { workUnitId: 'settled', state: 'settled' },
          { workUnitId: 'elsewhere', state: 'held_elsewhere' }
        ])
      )

      expect(yield* units).toEqual(['waiting'])
      const reported: ReportedEnvironmentEnd[] = []
      yield* environments.report(ends => Effect.sync(() => void reported.push(...ends)))
      expect(reported.map(({ workUnitId, end }) => `${workUnitId} ${end}`)).toEqual(
        parkedUnits.slice(1).map(unit => `${unit} ended`)
      )
    }).pipe(Effect.scoped)
  )

  const parked = (unit: string) =>
    Effect.gen(function* () {
      const context = yield* left
      const { engine, environments, make } = context

      const id = yield* Effect.scoped(
        Effect.tap(
          environments.using(
            { workUnitId: unit, kind: 'agent' },
            Effect.tap(make(unit, 'runner-1', 'agent'), engine.start)
          ),
          environments.park
        )
      )

      return { ...context, id }
    })

  it.effect('are resumed for the attempt whose agent carries on, and deleted as it ends', () =>
    Effect.gen(function* () {
      const { engine, environments, id, units } = yield* parked('answered')

      yield* Effect.gen(function* () {
        expect(yield* environments.resumed('another')).toBeUndefined()
        expect(yield* environments.resumed('answered')).toEqual({ id, isWorking: false })
        expect(yield* engine.list({})).toMatchObject([{ id, state: 'running' }])
        expect(yield* environments.resumed('answered')).toBeUndefined()
        yield* environments.sweep(() => Effect.succeed([{ workUnitId: 'answered', state: 'settled' }]))
        expect(yield* units).toEqual(['answered'])
        yield* environments.carriesOn(id)
      }).pipe(Effect.scoped)

      expect(yield* units).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect.each([
    { name: 'is given back', end: Effect.void },
    { name: 'fails', end: Effect.fail('the Engine is away') }
  ])('are paused again when the attempt $name before its agent started', ({ end }) =>
    Effect.gen(function* () {
      const { engine, environments, id } = yield* parked('answered')
      yield* Effect.exit(Effect.scoped(Effect.andThen(environments.resumed('answered'), end)))

      expect(yield* engine.list({})).toMatchObject([{ id, state: 'paused' }])
      expect(yield* environments.resumed('answered')).toEqual({ id, isWorking: false })
    }).pipe(Effect.scoped)
  )

  it.effect.each([
    { name: 'deleted when the attempt is canceled', isLeft: false, states: [] },
    { name: 'paused again when its Runner stops', isLeft: true, states: ['paused'] }
  ])('are $name before its agent started', ({ isLeft, states }) =>
    Effect.gen(function* () {
      const { engine, environments } = yield* parked('answered')
      const isResumed = yield* Deferred.make<void>()

      const attempt = yield* environments
        .resumed('answered')
        .pipe(
          Effect.andThen(Deferred.succeed(isResumed, undefined)),
          Effect.andThen(Effect.never),
          Effect.scoped,
          Effect.forkChild
        )

      yield* Deferred.await(isResumed)

      if (isLeft) yield* environments.leave('answered')
      yield* Fiber.interrupt(attempt)

      expect((yield* engine.list({})).map(({ state }) => state)).toEqual(states)
    }).pipe(Effect.scoped)
  )

  it.effect('reach nothing from before they are resumed until they are given a network', () =>
    Effect.gen(function* () {
      const { engine, id, spec } = yield* parked('answered')
      yield* engine.setNetwork(id, { allowed: [NetworkHost.make('removed.test')], blocked: [] })
      let resumedWith: unknown

      const environments = makeCheckEnvironments({
        engine: {
          ...engine,
          resume: environment =>
            Effect.suspend(() => {
              resumedWith = spec(environment)?.network

              return engine.resume(environment)
            })
        },
        runnerId: 'runner-1',
        noteKey: 'note-key'
      })

      yield* environments.resumed('answered')
      expect(resumedWith).toEqual({ allowed: [], blocked: [] })
    }).pipe(Effect.scoped)
  )

  it.effect('are kept running when they cannot be paused, until a sweep pauses them', () =>
    Effect.gen(function* () {
      const { engine, make, units } = yield* left
      let isFull = true

      const environments = makeCheckEnvironments({
        engine: {
          ...engine,
          pause: environment =>
            isFull
              ? Effect.fail(new EngineRefused({ operation: 'pause an Environment', reason: 'the disk is full' }))
              : engine.pause(environment)
        },
        runnerId: 'runner-1',
        noteKey: 'note-key'
      })

      const work = { workUnitId: 'asking', kind: 'agent' } as const

      yield* environments
        .using(work, Effect.tap(make('asking', 'runner-1', 'agent'), engine.start))
        .pipe(Effect.flatMap(environments.park), Effect.scoped)
      const sweep = environments.sweep(() => Effect.succeed([{ workUnitId: 'asking', state: 'held' }]))
      yield* sweep
      expect(yield* units).toEqual(['asking'])
      expect(yield* engine.list({})).toMatchObject([{ state: 'running' }])

      isFull = false
      yield* sweep
      expect(yield* engine.list({})).toMatchObject([{ state: 'paused' }])
      expect(yield* environments.resumed('asking')).toBeDefined()
    }).pipe(Effect.scoped)
  )

  it.effect('are reported lost, with why, when they end while an agent carries on in them', () =>
    Effect.gen(function* () {
      const { environments, id, kill } = yield* parked('answered')
      const reported: ReportedEnvironmentEnd[] = []

      yield* Effect.gen(function* () {
        yield* environments.resumed('answered')

        const work = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              yield* environments.takeUp('answered', id)
              yield* environments.carriesOn(id)
              yield* kill(id, 'out_of_memory')

              return yield* new CheckEnvironmentLost({ reason: 'its VM ended' })
            })
          )
        )

        expect(Exit.isFailure(work)).toBe(true)
      }).pipe(Effect.scoped)

      yield* environments.report(ends => Effect.sync(() => void reported.push(...ends)))
      expect(reported).toMatchObject([{ environment: id, end: 'lost', loss: 'out_of_memory', carriedOn: true }])
    }).pipe(Effect.scoped)
  )

  it.effect('that ended while they were parked, or cannot resume, are deleted and carried on in by none', () =>
    Effect.gen(function* () {
      const ended = yield* parked('ended')
      yield* ended.kill(ended.id, 'machine_restarted')
      expect(yield* Effect.scoped(ended.environments.resumed('ended'))).toBeUndefined()
      yield* ended.environments.sweep(() => Effect.succeed([{ workUnitId: 'ended', state: 'held' }]))
      expect(yield* ended.units).toEqual([])

      const refused = yield* parked('refused')

      const environments = makeCheckEnvironments({
        engine: {
          ...refused.engine,
          resume: () =>
            Effect.fail(new EngineRefused({ operation: 'resume an Environment', reason: 'its disk is gone' }))
        },
        runnerId: 'runner-1',
        noteKey: 'note-key'
      })

      expect(yield* Effect.scoped(environments.resumed('refused'))).toBeUndefined()
      expect(yield* refused.units).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect('are kept while the Engine is away as an attempt would resume them', () =>
    Effect.gen(function* () {
      const { engine, id, units } = yield* parked('answered')
      let isAway = true

      const environments = makeCheckEnvironments({
        engine: {
          ...engine,
          resume: environment =>
            isAway ? Effect.fail(new EngineUnavailable({ reason: 'it restarts' })) : engine.resume(environment)
        },
        runnerId: 'runner-1',
        noteKey: 'note-key'
      })

      const error = yield* Effect.flip(Effect.scoped(environments.resumed('answered')))
      expect(error).toEqual(
        new CheckEnvironmentLost({ reason: 'The Engine does not answer: it restarts', engineAway: true })
      )
      yield* environments.sweep(() => Effect.succeed([{ workUnitId: 'answered', state: 'held' }]))
      expect(yield* units).toEqual(['answered'])

      isAway = false
      expect(yield* environments.resumed('answered')).toEqual({ id, isWorking: false })
    }).pipe(Effect.scoped)
  )

  it.effect('are kept while a Verification uses them, also one that began during the sweep', () =>
    Effect.gen(function* () {
      const { make, environments, units } = yield* left
      yield* environments.using({ workUnitId: 'used', kind: 'check' }, make('used'))
      const idle = yield* make('taken-up')

      yield* environments.sweep(() =>
        Effect.as(environments.using({ workUnitId: 'taken-up', kind: 'check' }, Effect.succeed(idle)), [
          { workUnitId: 'taken-up', state: 'settled' }
        ])
      )

      expect(yield* units).toEqual(['used', 'taken-up'])
    }).pipe(Effect.scoped)
  )

  it.effect('are kept while they are made for no Work Unit, and end without a report', () =>
    Effect.gen(function* () {
      const { create, environments, units } = yield* left
      const forSnapshots = { workUnitId: undefined, kind: 'preparation' } as const

      yield* environments
        .using(
          forSnapshots,
          Effect.gen(function* () {
            yield* Effect.scoped(environments.using(forSnapshots, create({ kind: 'preparation' })))
            const id = yield* create({ kind: 'preparation' })
            yield* environments.sweep(() => Effect.succeed([]))

            return id
          })
        )
        .pipe(
          Effect.andThen(environments.sweep(() => Effect.succeed([]))),
          Effect.andThen(Effect.map(units, found => expect(found).toHaveLength(1))),
          Effect.scoped
        )

      expect(yield* units).toEqual([])
      yield* environments.report(ends => Effect.sync(() => expect(ends).toEqual([])))
      yield* create({ kind: 'preparation' })
      yield* environments.sweep(() => Effect.succeed([]))
      expect(yield* units).toEqual([])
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

  it.effect('are reported lost when a sweep finds their VMs ended, and ended when it deletes them itself', () =>
    Effect.gen(function* () {
      const { make, kill, environments } = yield* left
      const idle = yield* make('idle')
      const dead = yield* make('dead')
      yield* kill(dead, 'machine_restarted')
      yield* environments.sweep(() => Effect.succeed([]))
      const reported: ReportedEnvironmentEnd[] = []
      yield* environments.report(ends => Effect.sync(() => void reported.push(...ends)))

      expect(reported).toEqual([
        { environment: idle, workUnitId: 'idle', backend: 'vm', end: 'ended' },
        { environment: dead, workUnitId: 'dead', backend: 'vm', end: 'lost', loss: 'machine_restarted' }
      ])
    }).pipe(Effect.scoped)
  )

  it.effect('are reported until Kitman takes them, a hundred at most at a time, and then no more', () =>
    Effect.gen(function* () {
      const { make, environments } = yield* left
      yield* Effect.forEach(Array.from({ length: 101 }), (_, index) => make(`unit-${index}`))
      yield* environments.sweep(() => Effect.succeed([]))
      const batches: number[] = []
      const take = (ends: readonly ReportedEnvironmentEnd[]) => Effect.sync(() => void batches.push(ends.length))

      expect(yield* Effect.flip(environments.report(() => Effect.fail('away')))).toBe('away')
      const report = environments.report(take)
      yield* report
      yield* report
      yield* make('later')
      yield* environments.sweep(() => Effect.succeed([]))
      yield* report

      expect(batches).toEqual([100, 1, 1])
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

  it.effect('name the work whose checks run on and that no attempt follows, and that of every agent in them', () =>
    Effect.gen(function* () {
      const { engine, make, environments } = yield* left
      const running = (...given: Parameters<typeof make>) => Effect.tap(make(...given), engine.start)

      yield* running('left')
      yield* running('left')
      yield* make('never-started')
      yield* running('a-command', 'runner-1', 'command')
      yield* running('of-another', 'runner-2')
      yield* environments.using({ workUnitId: 'followed', kind: 'check' }, running('followed'))

      const agent = { workUnitId: 'parked', kind: 'agent' } as const

      yield* environments
        .using(agent, running('parked', 'runner-1', 'agent'))
        .pipe(Effect.tap(environments.park), Effect.scoped)
      yield* environments.using({ workUnitId: 'an-agent', kind: 'agent' }, running('an-agent', 'runner-1', 'agent'))

      expect(yield* environments.left).toEqual(['left', 'parked', 'an-agent'])
    }).pipe(Effect.scoped)
  )

  it.effect('are swept with test VMs that were left, but not with one a test may still use', () =>
    Effect.gen(function* () {
      const { engine, environments } = yield* left

      const testVm = engine.create({
        runnerId: 'runner-1',
        work: { kind: 'other' },
        image: EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`),
        cpus: 1,
        memory: GiB.make(1)
      })

      const sweep = environments.sweep(() => Effect.die('no checks were left'))
      yield* testVm
      yield* sweep
      yield* TestClock.adjust('9 minutes')
      const { id: later } = yield* testVm
      yield* sweep
      expect(yield* engine.list({})).toHaveLength(2)

      yield* TestClock.adjust('1 minute')
      yield* sweep
      expect(yield* engine.list({})).toMatchObject([{ id: later }])
    }).pipe(Effect.scoped)
  )

  it.effect('are deleted when they are of work that starts over, whoever holds it, unless it runs', () =>
    Effect.gen(function* () {
      const { make, environments, units } = yield* left
      yield* environments.using({ workUnitId: 'running', kind: 'command' }, make('running', 'runner-1', 'command'))
      yield* make('left', 'runner-1', 'command')
      yield* environments.sweep(() => Effect.die('no checks were left'))

      expect(yield* units).toEqual(['running'])
    }).pipe(Effect.scoped)
  )

  it.effect('are known as not removed from when the Engine refuses to delete them until it has', () =>
    Effect.gen(function* () {
      const { create, engine } = yield* left
      let refuses = true

      const environments = makeCheckEnvironments({
        engine: {
          ...engine,
          remove: environment =>
            refuses
              ? Effect.fail(new EngineRefused({ operation: 'delete an Environment', reason: 'it was busy' }))
              : engine.remove(environment)
        },
        runnerId: 'runner-1',
        noteKey: 'note-key'
      })

      const id = yield* Effect.scoped(
        environments.using({ workUnitId: undefined, kind: 'preparation' }, create({ kind: 'preparation' }))
      )

      expect(environments.wasNotRemoved(id)).toBe(true)
      refuses = false
      yield* environments.sweep(() => Effect.succeed([]))
      expect(environments.wasNotRemoved(id)).toBe(false)
    }).pipe(Effect.scoped)
  )

  it.effect('are kept while they are being made', () =>
    Effect.gen(function* () {
      const { make, environments, units } = yield* left

      yield* environments.using(
        { workUnitId: 'new', kind: 'command' },
        Effect.tap(make('new', 'runner-1', 'command'), () => environments.sweep(() => Effect.succeed([])))
      )

      expect(yield* units).toEqual(['new'])
    }).pipe(Effect.scoped)
  )

  it.effect('are left as their Runner stops only when they are of checks', () =>
    Effect.gen(function* () {
      const { make, environments, units } = yield* left

      yield* Effect.forEach(['check', 'command'] as const, kind =>
        Effect.scoped(
          Effect.andThen(
            environments.using({ workUnitId: kind, kind }, make(kind, 'runner-1', kind)),
            environments.leave(kind)
          )
        )
      )

      expect(yield* units).toEqual(['check'])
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

  it.effect(
    'keep a Run Environment idle for 2 minutes, pause it, resume and reassign it, and delete when settled or after 24 hours paused',
    () =>
      Effect.gen(function* () {
        const { engine, make, spec } = yield* left
        const resumedWith: unknown[] = []

        const assigned: {
          readonly id: string
          readonly workUnitId: string | undefined
          readonly idle?: true
        }[] = []

        const tracked = makeCheckEnvironments({
          engine: {
            ...engine,
            resume: environment =>
              Effect.suspend(() => {
                resumedWith.push(spec(environment)?.network)

                return engine.resume(environment)
              }),
            assign: (environment, work) =>
              Effect.suspend(() => {
                assigned.push({
                  id: environment,
                  workUnitId: work.workUnitId,
                  ...('idle' in work && work.idle === true ? { idle: true as const } : undefined)
                })

                return engine.assign(environment, work)
              })
          },
          runnerId: 'runner-1',
          noteKey: 'note-key'
        })

        const id = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* tracked.using(
              { workUnitId: 'step-1', kind: 'agent' },
              Effect.tap(make('step-1', 'runner-1', 'agent'), engine.start)
            )

            expect(yield* tracked.tryClaimForRun('run-1', env)).toBe(true)
            yield* Effect.scoped(
              Effect.gen(function* () {
                const concurrent = yield* tracked.using(
                  { workUnitId: 'step-concurrent', kind: 'agent' },
                  make('step-concurrent', 'runner-1', 'agent')
                )

                expect(yield* tracked.tryClaimForRun('run-1', concurrent)).toBe(false)
              })
            )
            yield* tracked.idleForRun(env, { runId: 'run-1', repoBindingId: 'repo-1', hasLogin: false })

            return env
          })
        )

        // Idle Run Environment is not claimed as a parked Step or reported in `left`.
        expect(yield* tracked.left).toEqual([])
        expect(yield* tracked.resumed('step-1')).toBeUndefined()
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id, state: 'running' }])

        // Not paused before 2 minutes idle.
        yield* TestClock.adjust(runEnvironmentPauseTime)
        yield* TestClock.adjust('-1 second')
        yield* tracked.sweep(
          () => Effect.succeed([{ workUnitId: 'step-1', state: 'settled' }]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id, state: 'running' }])

        // Paused at 2 minutes idle even though step-1 is settled.
        yield* TestClock.adjust('1 second')
        yield* tracked.sweep(
          () => Effect.succeed([{ workUnitId: 'step-1', state: 'settled' }]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id, state: 'paused' }])

        // Resumed with noNetwork before resume, and reassigned to step-2.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const taken = yield* tracked.takeForRun({
              runId: 'run-1',
              workUnitId: 'step-2',
              repoBindingId: 'repo-1',
              hasLogin: false
            })

            expect(taken).toEqual({ id, wasPaused: true })
            expect(resumedWith).toEqual([{ allowed: [], blocked: [] }])
            expect(assigned).toEqual([
              { id, workUnitId: 'step-1', idle: true },
              { id, workUnitId: 'step-2' }
            ])
            expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([
              { id, state: 'running', work: { workUnitId: 'step-2' } }
            ])
            yield* tracked.idleForRun(id, { runId: 'run-1', repoBindingId: 'repo-1', hasLogin: false })
          })
        )

        // Pause again and delete after 24 hours paused.
        yield* TestClock.adjust('2 minutes')
        yield* tracked.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id, state: 'paused' }])

        yield* TestClock.adjust('1439 minutes')
        yield* tracked.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([{ id, state: 'paused' }])

        yield* TestClock.adjust('1 minute')
        yield* tracked.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toEqual([])

        // Deleted when the Run settles (even while running).
        const second = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* tracked.using(
              { workUnitId: 'step-3', kind: 'agent' },
              Effect.tap(make('step-3', 'runner-1', 'agent'), engine.start)
            )

            yield* tracked.tryClaimForRun('run-2', env)
            yield* tracked.idleForRun(env, { runId: 'run-2', repoBindingId: 'repo-1', hasLogin: false })

            return env
          })
        )

        yield* tracked.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed(['run-2'])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toEqual([])

        // External deletion of a paused Run Environment causes takeForRun to return undefined.
        const third = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* tracked.using(
              { workUnitId: 'step-4', kind: 'agent' },
              Effect.tap(make('step-4', 'runner-1', 'agent'), engine.start)
            )

            yield* tracked.tryClaimForRun('run-3', env)
            yield* tracked.idleForRun(env, { runId: 'run-3', repoBindingId: 'repo-1', hasLogin: false })

            return env
          })
        )

        yield* engine.remove(third)
        expect(
          yield* Effect.scoped(
            tracked.takeForRun({ runId: 'run-3', workUnitId: 'step-5', repoBindingId: 'repo-1', hasLogin: false })
          )
        ).toBeUndefined()
        expect(second).not.toBe(id)
      }).pipe(Effect.scoped)
  )

  it.effect(
    'does not misreport or reclaim idle Run Environments after a Runner restart, and sweeps them by Run settlement',
    () =>
      Effect.gen(function* () {
        const { engine, make, environments } = yield* left

        const runningIdle = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* environments.using(
              { workUnitId: 'step-1', kind: 'agent' },
              Effect.tap(make('step-1', 'runner-1', 'agent'), engine.start)
            )

            yield* environments.tryClaimForRun('run-1', env)
            yield* environments.idleForRun(env, { runId: 'run-1', repoBindingId: 'repo-1', hasLogin: false })

            return env
          })
        )

        const pausedIdle = yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* environments.using(
              { workUnitId: 'step-2', kind: 'agent' },
              Effect.tap(make('step-2', 'runner-1', 'agent'), engine.start)
            )

            yield* environments.tryClaimForRun('run-2', env)
            yield* environments.idleForRun(env, { runId: 'run-2', repoBindingId: 'repo-1', hasLogin: false })

            return env
          })
        )

        yield* engine.pause(pausedIdle)

        // Simulate a Runner restart with fresh in-memory state.
        const restarted = makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' })

        expect(yield* restarted.left).toEqual([])
        expect(restarted.isLeftAtWork('step-1')).toBe(false)
        expect(restarted.isLeftAtWork('step-2')).toBe(false)
        expect(yield* Effect.scoped(restarted.resumed('step-1'))).toBeUndefined()
        expect(yield* Effect.scoped(restarted.resumed('step-2'))).toBeUndefined()

        // Step holds being settled must not cause sweep to delete idle Run Environments.
        yield* restarted.sweep(
          () =>
            Effect.succeed([
              { workUnitId: 'step-1', state: 'settled' },
              { workUnitId: 'step-2', state: 'settled' }
            ]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([
          { id: runningIdle, state: 'running', work: { idle: true } },
          { id: pausedIdle, state: 'paused', work: { idle: true } }
        ])

        // After 2 minutes, the running idle Environment is paused.
        yield* TestClock.adjust(runEnvironmentPauseTime)
        yield* restarted.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([
          { id: runningIdle, state: 'paused', work: { idle: true } },
          { id: pausedIdle, state: 'paused', work: { idle: true } }
        ])

        // Settling run-1 deletes runningIdle; pausedIdle remains until run-2 settles or 24 hours elapse.
        yield* restarted.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed(['run-1'])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toMatchObject([
          { id: pausedIdle, state: 'paused', work: { idle: true } }
        ])

        yield* TestClock.adjust('24 hours')
        yield* restarted.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed([])
        )
        expect(yield* engine.list({ runnerId: 'runner-1' })).toEqual([])
      }).pipe(Effect.scoped)
  )
})
