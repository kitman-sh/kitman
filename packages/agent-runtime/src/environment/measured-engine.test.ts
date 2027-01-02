import { describe, expect, it } from '@effect/vitest'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import * as Scope from 'effect/Scope'
import * as Context from 'effect/Context'
import * as TestClock from 'effect/testing/TestClock'
import {
  type Command,
  type CommandExit,
  Engine,
  EngineRefused,
  type EngineValue,
  EnvironmentImage,
  type EnvironmentKind,
  type EnvironmentWork,
  GiB
} from './engine'
import { readCommandOutput } from './engine-suite.test-support'
import { type EnvironmentSize, SizeReportFailed, SizeReports } from './environment-sizes'
import { makeInMemoryEngine } from './in-memory-engine.test-support'
import { measuredEngine } from './measured-engine'

const work = (workUnitId: string, kind: Exclude<EnvironmentKind, 'other' | 'spare'> = 'agent'): EnvironmentWork => ({
  kind,
  runId: 'run-1',
  workUnitId,
  repoBindingId: 'binding-1'
})

const file = '/data/sizes/runner-1.json'

const image = EnvironmentImage.make(`registry.test/image@sha256:${'0'.repeat(64)}`)

/** Files in memory, so that no test waits for a disk while the test clock moves. */
const memoryFiles = Layer.suspend(() => {
  const files = new Map<string, string>()
  // It finds no file.
  const empty = FileSystem.makeNoop({})

  const found = (path: string) =>
    Effect.suspend(() => {
      const text = files.get(path)

      return text === undefined ? empty.readFileString(path) : Effect.succeed(text)
    })

  return FileSystem.layerNoop({
    makeDirectory: () => Effect.void,
    readFileString: found,
    writeFileString: (path, text) => Effect.sync(() => void files.set(path, text)),
    rename: (from, to) =>
      Effect.map(found(from), text => {
        files.set(to, text)
        files.delete(from)
      })
  })
})

/** A machine with an Engine, whose Runner can be started and stopped. Named commands run until `finish` ends them. */
const testMachine = Effect.gen(function* () {
  const exits = new Map<string, Deferred.Deferred<CommandExit>>()

  const exitOf = (name: string) => {
    const exit = exits.get(name) ?? Deferred.makeUnsafe<CommandExit>()
    exits.set(name, exit)

    return exit
  }

  const fake = makeInMemoryEngine({ run: ({ name = '' }) => Deferred.await(exitOf(name)) })
  const engine = Context.get(yield* Layer.build(fake.layer), Engine)
  const reported: EnvironmentSize[] = []
  let refusals = 0

  const reports = Layer.succeed(SizeReports, {
    report: size =>
      Effect.suspend(() => {
        if (refusals === 0) return Effect.sync(() => void reported.push(size))
        refusals -= 1

        return Effect.fail(new SizeReportFailed({ reason: 'Kitman is away' }))
      })
  })

  /** Starts the Runner over `base`; its first look at the Engine is done when this returns. */
  const startRunner = (options: { readonly base?: EngineValue; readonly reports?: boolean } = {}) =>
    Effect.gen(function* () {
      const scope = yield* Effect.acquireRelease(Scope.make(), opened => Scope.close(opened, Exit.void))

      const layer = measuredEngine({ runnerId: 'runner-1', file }).pipe(
        Layer.provide(Layer.succeed(Engine, options.base ?? engine)),
        Layer.provide(options.reports === false ? Layer.empty : reports)
      )

      const measured = Context.get(yield* Layer.buildWithScope(layer, scope), Engine)
      yield* pass(0)

      return { engine: measured, stop: Scope.close(scope, Exit.void) }
    })

  const makeEnvironment = (made: EnvironmentWork) =>
    Effect.gen(function* () {
      const { id } = yield* engine.create({
        runnerId: 'runner-1',
        work: made,
        image,
        cpus: 2,
        memory: GiB.make(4)
      })

      yield* fake.setUsage(id, { cpuMillis: 0, memoryMib: 50 })
      yield* engine.start(id)

      return id
    })

  return {
    fake,
    engine,
    reported,
    startRunner,
    makeEnvironment,
    refuseReports: (times: number) => Effect.sync(() => void (refusals = times)),
    finish: (name: string, exit: CommandExit = { exitCode: 0 }) => Deferred.succeed(exitOf(name), exit)
  }
})

/** Lets `seconds` pass, one after another, with everything done that each sets off. */
const pass = (seconds: number) =>
  Effect.gen(function* () {
    const settled = Effect.forEach(
      Array.from({ length: 20 }),
      () => Effect.callback<void>(resume => void setImmediate(() => resume(Effect.void))),
      {
        discard: true
      }
    )

    yield* settled

    for (let second = 0; second < seconds; second += 1) {
      yield* TestClock.adjust('1 second')
      yield* settled
    }
  })

const exitCodeOf = (engine: EngineValue, command: Command) =>
  Effect.map(readCommandOutput(command).pipe(Effect.provideService(Engine, engine)), ({ exit }) => exit?.exitCode)

const withMemoryFiles = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  body.pipe(Effect.scoped, Effect.provide([memoryFiles, Path.layer]))

describe('measuredEngine', () => {
  it.effect('gives the peak memory, processor time and duration of the work in an Environment it did not make', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1'))
      yield* pass(2)
      yield* machine.fake.setUsage(id, { cpuMillis: 1500, memoryMib: 900 })
      yield* pass(1)
      yield* machine.fake.setUsage(id, { cpuMillis: 2500, memoryMib: 200 })
      yield* pass(3)
      yield* machine.engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toEqual([
        {
          id: expect.any(String),
          environment: id,
          work: work('unit-1'),
          startedAtMillis: 1000,
          endedAtMillis: 6000,
          peakMemoryMib: 900,
          cpuMillis: 2500,
          durationMillis: 5000,
          partial: false
        }
      ])
    }).pipe(withMemoryFiles)
  )

  it.effect('gives setup and each check in one Environment a size of its own', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const runner = yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1', 'check'))
      yield* pass(1)
      let cpuMillis = 0

      for (const [name, seconds, memoryMib] of [
        ['setup', 4, 700],
        ['lint', 2, 300],
        ['test', 6, 1200]
      ] as const) {
        const command = yield* runner.engine.run(id, { command: ['sh'], name })
        const following = yield* Effect.forkChild(exitCodeOf(runner.engine, command))
        cpuMillis += seconds * 500
        yield* machine.fake.setUsage(id, { cpuMillis, memoryMib })
        yield* pass(seconds)
        yield* machine.fake.setUsage(id, { cpuMillis, memoryMib: 100 })
        yield* pass(0)
        yield* machine.finish(name)
        expect(yield* Fiber.join(following)).toBe(0)
      }

      yield* pass(3)
      yield* runner.engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toMatchObject([
        { name: 'setup', peakMemoryMib: 700, cpuMillis: 2000, durationMillis: 4000, partial: false },
        { name: 'lint', peakMemoryMib: 300, cpuMillis: 1000, durationMillis: 2000, partial: false },
        { name: 'test', peakMemoryMib: 1200, cpuMillis: 3000, durationMillis: 6000, partial: false }
      ])
      expect(new Set(machine.reported.map(size => size.id)).size).toBe(3)
    }).pipe(withMemoryFiles)
  )

  it.effect('starts a new size when an Environment is given to another Work Unit', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const runner = yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1'))
      yield* machine.fake.setUsage(id, { cpuMillis: 3000, memoryMib: 800 })
      yield* pass(4)
      yield* runner.engine.assign(id, work('unit-2'))
      yield* machine.fake.setUsage(id, { cpuMillis: 3700, memoryMib: 400 })
      yield* pass(2)
      yield* runner.engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toMatchObject([
        { work: work('unit-1'), peakMemoryMib: 800, cpuMillis: 3000, durationMillis: 3000, partial: false },
        { work: work('unit-2'), peakMemoryMib: 400, cpuMillis: 700, durationMillis: 2000, partial: false }
      ])
    }).pipe(withMemoryFiles)
  )

  it.effect('keeps the size of a check, and its id, through a restart of the Runner, and marks it partial', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const machine = yield* testMachine
      const first = yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1', 'check'))
      const command = yield* first.engine.run(id, { command: ['sh'], name: 'test' })
      yield* machine.fake.setUsage(id, { cpuMillis: 2000, memoryMib: 900 })
      yield* pass(3)
      yield* first.stop
      const before = yield* fs.readFileString(file)
      yield* machine.fake.setUsage(id, { cpuMillis: 9000, memoryMib: 600 })
      yield* pass(20)
      const second = yield* machine.startRunner()
      yield* machine.finish('test', { exitCode: 3 })

      expect(yield* exitCodeOf(second.engine, command)).toBe(3)
      yield* second.engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toMatchObject([
        { name: 'test', peakMemoryMib: 900, cpuMillis: 9000, durationMillis: 23_000, partial: true }
      ])
      expect(before).toContain(machine.reported[0]?.id)
    }).pipe(withMemoryFiles)
  )

  it.effect('leaves a size whole when the Runner is back within 10 seconds', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const first = yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1'))
      yield* pass(3)
      yield* first.stop
      yield* pass(8)
      yield* machine.startRunner()
      yield* pass(1)
      yield* machine.engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toMatchObject([{ durationMillis: 11_000, partial: false }])
    }).pipe(withMemoryFiles)
  )

  for (const [failure, sample] of [
    ['fails', Effect.fail(new EngineRefused({ operation: 'measure an Environment', reason: 'it is broken' }))],
    ['breaks', Effect.die('broken')]
  ] as const)
    it.effect(`leaves the result of the work alone when every sample ${failure}`, () =>
      Effect.gen(function* () {
        const machine = yield* testMachine
        const { engine } = yield* machine.startRunner({ base: { ...machine.engine, sample: () => sample } })
        const id = yield* machine.makeEnvironment(work('unit-1', 'check'))
        const command = yield* engine.run(id, { command: ['sh'], name: 'test' })
        yield* pass(3)
        yield* machine.finish('test', { exitCode: 4 })

        expect(yield* exitCodeOf(engine, command)).toBe(4)
        yield* engine.remove(id)
        yield* pass(2)
        expect(machine.reported).toMatchObject([{ name: 'test', durationMillis: 3000, partial: true }])
      }).pipe(withMemoryFiles)
    )

  it.effect('holds work up for no more than a second when a sample never answers', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const { engine } = yield* machine.startRunner({ base: { ...machine.engine, sample: () => Effect.never } })
      const id = yield* machine.makeEnvironment(work('unit-1', 'check'))
      yield* pass(1)
      const running = yield* Effect.forkChild(engine.run(id, { command: ['sh'], name: 'test' }))
      yield* pass(1)

      const exit = running.pollUnsafe()
      expect(exit !== undefined && Exit.isSuccess(exit)).toBe(true)
    }).pipe(withMemoryFiles)
  )

  it.effect('gives an agent Step and its after-merge, under one Work Unit, a size each', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      yield* machine.startRunner()
      const agent = yield* machine.makeEnvironment(work('unit-1', 'agent'))
      const afterMerge = yield* machine.makeEnvironment(work('unit-1', 'after_merge'))
      yield* machine.fake.setUsage(agent, { cpuMillis: 100, memoryMib: 500 })
      yield* machine.fake.setUsage(afterMerge, { cpuMillis: 200, memoryMib: 700 })
      yield* pass(3)
      yield* machine.engine.remove(agent)
      yield* machine.engine.remove(afterMerge)
      yield* pass(2)

      const [one, other] = machine.reported

      expect(machine.reported).toMatchObject([
        { environment: agent, work: { workUnitId: 'unit-1', kind: 'agent' }, peakMemoryMib: 500 },
        { environment: afterMerge, work: { workUnitId: 'unit-1', kind: 'after_merge' }, peakMemoryMib: 700 }
      ])
      expect(one?.id).not.toBe(other?.id)
    }).pipe(withMemoryFiles)
  )

  it.effect('ends the size of a check with its VM', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const { engine } = yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1', 'check'))
      yield* pass(1)
      yield* engine.run(id, { command: ['sh'], name: 'test' })
      yield* pass(2)
      yield* machine.fake.kill(id)
      yield* engine.start(id)
      yield* pass(2)

      expect(machine.reported).toMatchObject([{ name: 'test', durationMillis: 2000, partial: true }])
    }).pipe(withMemoryFiles)
  )

  it.effect('gives the size of a check that ran out of memory the memory its Environment had', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const { engine } = yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1', 'check'))

      const run = (name: string, exit: CommandExit) =>
        Effect.gen(function* () {
          const command = yield* engine.run(id, { command: ['sh'], name })
          yield* pass(1)
          yield* machine.finish(name, exit)
          yield* readCommandOutput(command).pipe(Effect.provideService(Engine, engine))
        })

      yield* run('lint', { exitCode: 1 })
      yield* run('test', { exitCode: 137, outOfMemory: true })
      yield* pass(2)

      expect(machine.reported.map(({ name, outOfMemoryMib }) => ({ name, outOfMemoryMib }))).toEqual([
        { name: 'lint', outOfMemoryMib: undefined },
        { name: 'test', outOfMemoryMib: 4096 }
      ])
    }).pipe(withMemoryFiles)
  )

  it.effect(
    'gives the whole size of work whose VM the machine ended for memory the memory it had, but for a program',
    () =>
      Effect.gen(function* () {
        const machine = yield* testMachine
        const { engine } = yield* machine.startRunner()
        const command = yield* machine.makeEnvironment(work('unit-1', 'command'))
        const agent = yield* machine.makeEnvironment(work('unit-2', 'agent'))
        const afterMerge = yield* machine.makeEnvironment(work('unit-2', 'after_merge'))
        const program = yield* machine.makeEnvironment(work('unit-3', 'program'))
        yield* pass(2)

        for (const id of [command, agent, afterMerge, program]) {
          yield* machine.fake.kill(id, 'out_of_memory')
          expect(yield* engine.lossOf(id)).toBe('out_of_memory')
          yield* engine.remove(id)
        }

        yield* pass(2)

        expect(machine.reported.map(size => [size.work.kind, size.outOfMemoryMib])).toEqual([
          ['command', 4096],
          ['agent', 4096],
          ['after_merge', 4096],
          ['program', undefined]
        ])
      }).pipe(withMemoryFiles)
  )

  it.effect('marks the size of a lost Environment partial, and gives the one after it a size of its own', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const { engine } = yield* machine.startRunner()
      const lost = yield* machine.makeEnvironment(work('unit-1'))
      yield* pass(2)
      yield* machine.fake.kill(lost)
      yield* pass(3)
      yield* engine.remove(lost)
      const next = yield* machine.makeEnvironment(work('unit-1'))
      yield* pass(2)
      yield* engine.remove(next)
      yield* pass(2)

      expect(machine.reported).toMatchObject([
        { environment: lost, partial: true, durationMillis: 2000 },
        { environment: next, partial: false }
      ])
    }).pipe(withMemoryFiles)
  )

  it.effect('adds up the processor time of a VM that started anew, from where it was last paused', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const { engine } = yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1'))
      yield* machine.fake.setUsage(id, { cpuMillis: 1000, memoryMib: 100 })
      yield* pass(1)
      yield* machine.engine.pause(id)
      yield* pass(2)
      yield* machine.engine.resume(id)
      yield* machine.fake.setUsage(id, { cpuMillis: 5000, memoryMib: 100 })
      yield* pass(1)
      yield* machine.fake.setUsage(id, { cpuMillis: 1300, memoryMib: 100 })
      yield* pass(1)
      yield* machine.fake.kill(id)
      yield* pass(1)
      yield* engine.start(id)
      yield* machine.fake.setUsage(id, { cpuMillis: 1600, memoryMib: 100 })
      yield* pass(1)
      yield* machine.engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toMatchObject([{ cpuMillis: 5000 + 300 + 600, partial: true }])
    }).pipe(withMemoryFiles)
  )

  it.effect('keeps a check whole through a long pause that kept a lower count than was last sampled', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      let saving = false

      const sample: EngineValue['sample'] = id =>
        saving ? Effect.succeed({ cpuMillis: 0, pausedCpuMillis: 0, memoryMib: 0 }) : machine.engine.sample(id)

      const { engine } = yield* machine.startRunner({ base: { ...machine.engine, sample } })
      const id = yield* machine.makeEnvironment(work('unit-1', 'check'))
      yield* pass(1)
      const command = yield* engine.run(id, { command: ['sh'], name: 'test' })
      yield* machine.fake.setUsage(id, { cpuMillis: 1000, memoryMib: 100 })
      yield* pass(1)
      yield* machine.fake.setUsage(id, { cpuMillis: 900, memoryMib: 100 })
      yield* machine.engine.pause(id)
      saving = true
      yield* pass(2)
      saving = false
      yield* pass(30)
      yield* machine.engine.resume(id)
      yield* machine.fake.setUsage(id, { cpuMillis: 1100, memoryMib: 100 })
      yield* pass(1)
      yield* machine.finish('test')
      yield* exitCodeOf(engine, command)
      yield* engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toMatchObject([{ name: 'test', cpuMillis: 1000 + 200, partial: false }])
    }).pipe(withMemoryFiles)
  )

  it.effect('counts on from a pause that ended before the next sample', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1'))
      yield* machine.fake.setUsage(id, { cpuMillis: 1000, memoryMib: 100 })
      yield* pass(1)
      yield* machine.engine.pause(id)
      yield* machine.engine.resume(id)
      yield* machine.fake.setUsage(id, { cpuMillis: 1400, memoryMib: 100 })
      yield* pass(1)
      // The VM started anew.
      yield* machine.fake.setUsage(id, { cpuMillis: 1200, memoryMib: 100 })
      yield* pass(1)
      yield* machine.engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toMatchObject([{ cpuMillis: 1400 + 200, partial: true }])
    }).pipe(withMemoryFiles)
  )

  it.effect('ends a removed Environment once, though a look from before it was gone is still under way', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const answered = yield* Deferred.make<void>()
      let slow: string | undefined

      const sample: EngineValue['sample'] = id =>
        Effect.suspend(() => {
          const answer = machine.engine.sample(id)

          return id === slow ? Effect.tap(answer, () => Deferred.await(answered)) : answer
        })

      const { engine } = yield* machine.startRunner({ base: { ...machine.engine, sample } })
      const gone = yield* machine.makeEnvironment(work('unit-1'))
      const other = yield* machine.makeEnvironment(work('unit-2', 'check'))
      yield* pass(2)
      slow = gone
      yield* pass(1)
      yield* machine.engine.remove(gone)
      yield* engine.run(other, { command: ['sh'], name: 'test' })
      yield* Deferred.succeed(answered, undefined)
      yield* pass(3)

      expect(machine.reported).toMatchObject([{ environment: gone, partial: false }])
    }).pipe(withMemoryFiles)
  )

  it.effect('takes a VM that boots, or does not answer for a moment, for no loss', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      let silent = true

      const list: EngineValue['list'] = labels =>
        Effect.map(machine.engine.list(labels), listed =>
          listed.map(environment => (silent ? { ...environment, state: 'stopped' as const } : environment))
        )

      const { engine } = yield* machine.startRunner({ base: { ...machine.engine, list } })
      const id = yield* machine.makeEnvironment(work('unit-1', 'program'))
      yield* pass(3)
      silent = false
      yield* pass(2)
      const command = yield* engine.run(id, { command: ['sh'], name: 'busy' })
      yield* pass(2)
      silent = true
      yield* pass(1)
      silent = false
      yield* pass(2)
      yield* machine.finish('busy')
      yield* exitCodeOf(engine, command)
      yield* engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toMatchObject([
        { name: 'busy', partial: false },
        { startedAtMillis: 4000, partial: false }
      ])
    }).pipe(withMemoryFiles)
  )

  it.effect('leaves out the time an Environment was paused', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1'))
      yield* pass(3)
      yield* machine.engine.pause(id)
      yield* pass(30)
      yield* machine.engine.resume(id)
      yield* pass(3)
      yield* machine.engine.remove(id)
      yield* pass(2)

      // Each change is seen at the next sample.
      expect(machine.reported).toMatchObject([{ durationMillis: 5000, partial: false }])
    }).pipe(withMemoryFiles)
  )

  it.effect('takes no size of other work, of another Runner, or of an Environment that never started', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const { engine } = yield* machine.startRunner()
      const spec = { image, cpus: 1, memory: GiB.make(1) }
      const other = yield* machine.makeEnvironment({ kind: 'other' })
      const foreign = yield* engine.create({ ...spec, runnerId: 'runner-2', work: work('unit-1') })
      yield* engine.start(foreign.id)
      const idle = yield* engine.create({ ...spec, runnerId: 'runner-1', work: work('unit-2') })
      yield* engine.run(other, { command: ['true'], name: 'kvm' })
      yield* pass(2)
      yield* Effect.forEach([other, foreign.id, idle.id], id => engine.remove(id))
      yield* pass(2)

      expect(machine.reported).toEqual([])
    }).pipe(withMemoryFiles)
  )

  it.effect('drops the size of a check that did not start', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const { engine } = yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1', 'check'))
      yield* pass(1)
      yield* machine.engine.pause(id)

      expect(yield* Effect.flip(engine.run(id, { command: ['sh'], name: 'test' }))).toBeInstanceOf(EngineRefused)
      yield* engine.remove(id)
      yield* pass(2)
      expect(machine.reported).toEqual([])
    }).pipe(withMemoryFiles)
  )

  it.effect('waits out an Engine that is away, and marks what it could not sample for over 10 seconds', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1'))
      yield* pass(2)
      yield* machine.fake.stopService
      yield* pass(90)
      yield* machine.fake.startService
      yield* pass(3)
      yield* machine.engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toMatchObject([{ partial: true }])
      expect(machine.reported[0]?.durationMillis).toBeGreaterThan(90_000)
    }).pipe(withMemoryFiles)
  )

  it.effect('keeps finished sizes until they are taken, through a failure and a restart', () =>
    Effect.gen(function* () {
      const machine = yield* testMachine
      const first = yield* machine.startRunner({ reports: false })
      const id = yield* machine.makeEnvironment(work('unit-1'))
      yield* pass(2)
      yield* first.engine.remove(id)
      yield* pass(2)
      yield* first.stop
      yield* machine.refuseReports(1)
      const second = yield* machine.startRunner()
      yield* pass(5)
      expect(machine.reported).toEqual([])
      yield* pass(30)
      expect(machine.reported).toMatchObject([{ environment: id }])
      yield* second.stop
      yield* machine.startRunner()
      yield* pass(5)
      expect(machine.reported).toHaveLength(1)
    }).pipe(withMemoryFiles)
  )

  it.effect('sets a file it cannot read aside, and measures on', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const machine = yield* testMachine
      yield* fs.writeFileString(file, '{"environments": 3')
      yield* machine.startRunner()
      const id = yield* machine.makeEnvironment(work('unit-1'))
      yield* pass(2)
      yield* machine.engine.remove(id)
      yield* pass(2)

      expect(machine.reported).toHaveLength(1)
      expect(yield* fs.readFileString(`${file}.unreadable`)).toBe('{"environments": 3')
    }).pipe(withMemoryFiles)
  )
})
