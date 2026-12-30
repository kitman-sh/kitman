import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { Engine, EnvironmentImage, GiB } from '@kitman/agent-runtime/environment/engine'
import { type PausableEngine, pausableEngine } from '@kitman/agent-runtime/environment/engine-pause'
import { makeInMemoryEngine } from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import { programEngine } from '@kitman/agent-runtime/program-environments.test-support'
import { RunnerProblemReport } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import type { ServiceUpdate } from './service-switch'
import { joinedUpdateFailures, servicesUpdater } from './services-update'
import { makeRunnerId } from './services-update.test-support'
import { cliTest } from './test-support'

const runnerId = makeRunnerId()

describe('an update of the services that waits', () => {
  const spec = {
    runnerId,
    work: { kind: 'check', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: undefined },
    image: EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`),
    cpus: 1,
    memory: GiB.make(1)
  } as const

  /**
   * An updater that waits for nothing but the test clock: it keeps since when it waits in memory, as nothing says when
   * a real file is written.
   */
  const waiting = Effect.gen(function* () {
    const memory = makeInMemoryEngine()
    const files = new Map<string, string>()
    const absent = FileSystem.makeNoop({})

    const kept = FileSystem.makeNoop({
      readFileString: path =>
        Effect.suspend(() => {
          const text = files.get(path)

          return text === undefined ? absent.readFileString(path) : Effect.succeed(text)
        }),
      writeFileString: (path, text) => Effect.sync(() => void files.set(path, text)),
      remove: path => Effect.sync(() => void files.delete(path))
    })

    const engine = pausableEngine(Context.get(yield* Layer.build(memory.layer), Engine))
    const taken: string[] = []
    let downloads: 'fail' | 'work' = 'work'
    let vmsRun = true

    const update: ServiceUpdate = {
      service: 'Engine',
      version: '2.0.0',
      cutOff: false,
      unusable: false,
      prepare: Effect.suspend(() =>
        downloads === 'work' ? Effect.void : Effect.fail(new TestFailure({ message: 'no network' }))
      ),
      take: Effect.sync(() => void taken.push('Engine'))
    }

    return {
      engine: engine.engine,
      pausable: engine,
      memory,
      taken,
      update,
      setDownloads: (next: typeof downloads) => void (downloads = next),
      endVms: () => void (vmsRun = false),
      updater: (maySwitch?: () => boolean) => {
        const updater = servicesUpdater({
          runnerId,
          engine,
          vmsRun: Effect.sync(() => vmsRun),
          waitFile: '/waits',
          ...(maySwitch === undefined ? undefined : { maySwitch })
        })

        return {
          ...updater,
          update: (updates: readonly ServiceUpdate[], switched: Effect.Effect<void>) =>
            updater
              .update(updates, switched)
              .pipe(Effect.provideService(FileSystem.FileSystem, kept), Effect.provide(BunServices.layer))
        }
      }
    }
  })

  it.effect(
    'has the Runner claim as before for 24 hours, then nothing that needs an Environment until it is made',
    () =>
      Effect.gen(function* () {
        const { engine, taken, update, updater: open } = yield* waiting
        const { id } = yield* engine.create(spec)
        const first = open()
        const updating = yield* Effect.forkChild(first.update([update], Effect.void))
        yield* TestClock.adjust('23 hours')

        expect(first.claiming()).toBe(true)
        expect(first.report()).toEqual({
          engine: '2.0.0',
          since: '1970-01-01T00:00:00.000Z',
          claimsUntil: '1970-01-02T00:00:00.000Z',
          runIds: ['run-1']
        })

        // A restart of the Runner does not make it wait anew.
        yield* Fiber.interrupt(updating)
        const second = open()
        let claimingWhenSwitched: boolean | undefined

        const again = yield* Effect.forkChild(
          second.update(
            [update],
            Effect.sync(() => void (claimingWhenSwitched = second.claiming()))
          )
        )

        yield* TestClock.adjust('59 minutes')
        expect(second.claiming()).toBe(true)
        yield* TestClock.adjust('2 minutes')
        expect(second.claiming()).toBe(false)
        yield* TestClock.adjust('100 hours')
        expect(second.claiming()).toBe(false)
        expect(taken).toEqual([])

        yield* engine.remove(id)
        yield* TestClock.adjust('1 second')
        yield* Fiber.join(again)

        expect(taken).toEqual(['Engine'])
        expect(second.claiming()).toBe(true)
        expect(claimingWhenSwitched).toBe(true)
      })
  )

  it.live('waits on since the same moment after a restart of the Runner, from its file', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { engine, pausable, update } = yield* waiting
        yield* engine.create(spec)

        const sinceOfNew = Effect.gen(function* () {
          const updater = servicesUpdater({
            runnerId,
            engine: pausable,
            vmsRun: Effect.succeed(true),
            waitFile: `${home}/waits`
          })

          const updating = yield* Effect.forkChild(updater.update([update], Effect.void))

          while (updater.report() === undefined) yield* Effect.sleep('1 millis')

          const since = updater.report()?.since
          yield* Fiber.interrupt(updating)
          yield* Effect.sleep('2 millis')

          return since
        })

        expect([yield* sinceOfNew, yield* sinceOfNew]).toEqual(
          Array(2).fill(yield* (yield* FileSystem.FileSystem).readFileString(`${home}/waits`))
        )
      })
    )
  )

  it.effect('leaves the Runner its spare while other Environments run, until it stops claiming to switch', () =>
    cliTest(home =>
      Effect.gen(function* () {
        let pausable: PausableEngine | undefined

        const { engine, process } = yield* programEngine({
          directory: `${home}/engine`,
          on: real => (pausable = pausableEngine(real)).engine
        })

        const { programs } = yield* process

        if (pausable === undefined) return yield* Effect.die('no Engine')
        const { update } = yield* waiting
        const kinds = Effect.map(engine.list({}), found => found.map(({ work }) => work.kind))
        const whenTaken: (readonly string[])[] = []

        /** Moves the clock, with a moment for the Engine's real processes and files on either side. */
        const pass = (duration: Parameters<typeof TestClock.adjust>[0]) =>
          Effect.gen(function* () {
            yield* TestClock.withLive(Effect.sleep('30 millis'))
            yield* TestClock.adjust(duration)
            yield* TestClock.withLive(Effect.sleep('30 millis'))
          })

        /** Moves the clock until the Engine lists `expected`. */
        const lists = (...expected: readonly string[]) =>
          Effect.gen(function* () {
            for (let seconds = 0; seconds < 200; seconds += 1) {
              if ((yield* kinds).toSorted().join() === expected.join()) return
              yield* pass('1 second')
            }

            return yield* Effect.die(`the Engine never listed ${expected.join()}`)
          })

        const updater = servicesUpdater({
          runnerId,
          engine: pausable,
          vmsRun: Effect.succeed(true),
          waitFile: `${home}/waits`,
          withheldSpare: programs.withheld
        })

        yield* Effect.forkScoped(programs.keepSpare({ isWanted: () => updater.claiming(), fits: Effect.succeed(true) }))
        yield* lists('spare')

        const { id } = yield* engine.create(spec)

        const updating = yield* Effect.forkChild(
          updater.update(
            [
              {
                ...update,
                take: Effect.flatMap(Effect.orDie(kinds), found => Effect.sync(() => void whenTaken.push(found)))
              }
            ],
            Effect.void
          )
        )

        while (updater.report() === undefined) yield* pass('1 second')
        yield* pass('23 hours')
        expect((yield* kinds).toSorted()).toEqual(['check', 'spare'])
        yield* pass('2 hours')
        yield* lists('check')

        yield* engine.remove(id)
        yield* lists('spare')
        yield* Fiber.join(updating)
        expect(whenTaken).toEqual([[]])
      })
    )
  )

  it.effect.each([false, true])('waits for another worker of its Runner to finish, cut off: %s', cutOff =>
    Effect.gen(function* () {
      const { taken, update, updater: open } = yield* waiting
      let alone = false
      const updating = yield* Effect.forkChild(open(() => alone).update([{ ...update, cutOff }], Effect.void))
      yield* TestClock.adjust('1 minute')

      expect(taken).toEqual([])

      alone = true
      yield* TestClock.adjust('1 minute')
      yield* Fiber.join(updating)

      expect(taken).toEqual(['Engine'])
    })
  )

  it.effect('is made without an answer of the Engine once no VM runs', () =>
    Effect.gen(function* () {
      const { memory, taken, update, endVms, updater: open } = yield* waiting
      yield* memory.stopService
      const updating = yield* Effect.forkChild(open().update([update], Effect.void))
      yield* TestClock.adjust('5 minutes')
      expect(taken).toEqual([])

      endVms()
      yield* TestClock.adjust('2 minutes')
      yield* Fiber.join(updating)
      expect(taken).toEqual(['Engine'])
    })
  )

  it.effect('tries a failed download again while another update waits, and then makes both at once', () =>
    Effect.gen(function* () {
      const { engine, taken, update, setDownloads, updater: open } = yield* waiting
      const updater = open()
      const { id } = yield* engine.create(spec)

      const egress: ServiceUpdate = {
        ...update,
        service: 'Egress',
        version: '0.2.0',
        prepare: Effect.void,
        take: Effect.sync(() => void taken.push('Egress'))
      }

      let switched = 0
      setDownloads('fail')

      const updating = yield* Effect.forkChild(
        updater.update(
          [egress, update],
          Effect.sync(() => void (switched += 1))
        )
      )

      yield* TestClock.adjust('1 minute')

      expect(updater.report()).toMatchObject({ egress: '0.2.0' })
      expect(updater.report()).not.toHaveProperty('engine')
      expect(updater.problems()).toHaveLength(1)

      setDownloads('work')
      yield* TestClock.adjust('10 minutes')

      expect(updater.report()).toMatchObject({
        egress: '0.2.0',
        engine: '2.0.0',
        since: '1970-01-01T00:00:00.000Z',
        runIds: ['run-1']
      })
      expect(updater.problems()).toEqual([])
      expect(taken).toEqual([])

      yield* engine.remove(id)
      yield* TestClock.adjust('2 seconds')
      yield* Fiber.join(updating)

      expect(taken).toEqual(['Egress', 'Engine'])
      expect(switched).toBe(1)
    })
  )

  it.effect('waits on while the Engine does not say whether an Environment runs', () =>
    Effect.gen(function* () {
      const { memory, taken, update, updater: open } = yield* waiting
      yield* memory.stopService
      const updating = yield* Effect.forkChild(open().update([update], Effect.void))
      yield* TestClock.adjust('5 minutes')
      expect(taken).toEqual([])

      yield* memory.startService
      yield* TestClock.adjust('1 minute')
      yield* Fiber.join(updating)
      expect(taken).toEqual(['Engine'])
    })
  )

  it.effect('reports a download that fails, goes on without it, and tries it again', () =>
    Effect.gen(function* () {
      const { taken, update, setDownloads, updater: open } = yield* waiting
      const updater = open()
      setDownloads('fail')

      const egress: ServiceUpdate = {
        ...update,
        service: 'Egress',
        version: '0.2.0',
        prepare: Effect.void,
        take: Effect.sync(() => void taken.push('Egress'))
      }

      const updating = yield* Effect.forkChild(updater.update([egress, update], Effect.void))
      yield* TestClock.adjust('1 minute')

      expect(taken).toEqual(['Egress'])
      expect(updater.claiming()).toBe(true)
      expect(updater.problems()).toMatchObject([
        { code: 'update_failed', message: 'Updating the Engine to 2.0.0 failed at the download step: no network' }
      ])

      setDownloads('work')
      yield* TestClock.adjust('10 minutes')
      yield* Fiber.join(updating)

      expect(taken).toEqual(['Egress', 'Engine'])
      expect(updater.problems()).toEqual([])
    })
  )

  it('is one update_failed with what else failed to update, since Kitman keeps one of each code', () => {
    const failed = (message: string, fix: string) => ({ code: 'update_failed', message, fix }) as const
    const other = { code: 'disk_low', message: 'The disk is low.', fix: 'Free space.' } as const

    expect(joinedUpdateFailures([failed('A failed.', 'Fix A.'), other, failed('B failed.', 'Fix B.')])).toEqual([
      failed('A failed. B failed.', 'Fix A. Fix B.'),
      other
    ])

    const [long] = joinedUpdateFailures([failed('a'.repeat(500), 'Fix.'), failed('b'.repeat(500), 'Fix.')])
    expect(Schema.is(RunnerProblemReport)(long)).toBe(true)
    expect(long?.message).toContain('b')
  })
})
