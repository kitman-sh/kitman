// Its figures hold only on a machine that is not busy, so `test:environments` runs this file after the others, alone.
import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { Engine, GiB } from '@kitman/agent-runtime/environment/engine'
import { type EnvironmentSize, SizeReports } from '@kitman/agent-runtime/environment/environment-sizes'
import { readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { measuredEngine } from '@kitman/agent-runtime/environment/measured-engine'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import { detach, images, realEngineTests, startedMachine, stillDetached } from './environments.test-support'

/** Fills a buffer of 1 GiB over and over, which keeps one core busy, for 10 seconds. */
const takesOneGibAndOneCore = ['timeout', '10', 'dd', 'if=/dev/zero', 'of=/dev/null', 'bs=1G', 'count=1000000'] as const

realEngineTests(it => {
  it.effect('measures the memory and processor time a program in an Environment uses', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sizes-' })
      const runnerId = 'runner-measured'
      const reported: EnvironmentSize[] = []

      const engine = Context.get(
        yield* Layer.build(
          measuredEngine({ runnerId, file: `${directory}/sizes.json` }).pipe(
            Layer.provide(Layer.succeed(SizeReports, { report: size => Effect.sync(() => void reported.push(size)) }))
          )
        ),
        Engine
      )

      const { id } = yield* Effect.acquireRelease(
        engine.create({
          runnerId,
          work: { kind: 'program', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: undefined },
          image: images.alpine,
          cpus: 2,
          memory: GiB.make(2)
        }),
        environment => Effect.orDie(engine.remove(environment.id))
      )

      yield* engine.start(id)
      const command = yield* engine.run(id, { command: takesOneGibAndOneCore, name: 'busy' })
      yield* readCommandOutput(command).pipe(Effect.provideService(Engine, engine))
      yield* engine.remove(id)

      yield* Effect.sync(() => reported.length).pipe(
        Effect.repeat({ until: count => count === 2, schedule: Schedule.spaced('100 millis') }),
        Effect.timeout('20 seconds')
      )

      const [program, whole] = reported
      // A runner there is a VM itself, where running another took up to a fifth more: 12.07 s.
      const onGitHub = yield* Config.Boolean('GITHUB_ACTIONS').pipe(Config.withDefault(false))

      for (const size of [program, whole]) {
        expect(size?.partial).toBe(false)
        expect(size?.peakMemoryMib).toBeGreaterThan(1024 * 0.8)
        expect(size?.peakMemoryMib).toBeLessThan(1024 * 1.2)
        expect(size?.cpuMillis).toBeGreaterThan(10_000 * 0.8)
        expect(size?.cpuMillis).toBeLessThan(10_000 * (onGitHub ? 1.5 : 1.2))
      }

      expect(program).toMatchObject({ name: 'busy', environment: id })
      expect(whole).toMatchObject({ environment: id, work: { kind: 'program', workUnitId: 'unit-1' } })
      expect(whole).not.toHaveProperty('name')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('answers from a VM started from saved state in under 5 s', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { machines, machine: source, binding } = yield* startedMachine
      const detached = yield* machines.shell(source, detach)
      const saved = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-saved-' })}/state.checkpoint`
      yield* fs.writeFile(saved, yield* machines.checkpoint(source))

      const [took, answer] = yield* Effect.timed(
        Effect.gen(function* () {
          const machine = yield* machines.restore(saved)
          yield* machines.start(machine, binding('b'))

          return yield* machines.shell(machine, stillDetached)
        })
      )

      expect(answer).toBe(detached)
      expect(Duration.toMillis(took)).toBeLessThan(5000)
    }).pipe(Effect.provide(BunServices.layer))
  )
})
