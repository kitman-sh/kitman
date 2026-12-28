// Its figures hold only on a machine that is not busy, so `test:environments` runs this file after the others, alone.
import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { CheckPostgresImage } from '@kitman/agent-runtime/check-postgres-container'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { Engine, type EngineValue, GiB } from '@kitman/agent-runtime/environment/engine'
import { type EnvironmentSize, SizeReports } from '@kitman/agent-runtime/environment/environment-sizes'
import { readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { measuredEngine } from '@kitman/agent-runtime/environment/measured-engine'
import { makeEnvironmentSnapshots } from '@kitman/agent-runtime/environment-snapshots'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import { verifyingOn } from './checks-in-vm.test-support'
import { checkedWork, defaultBudget, verifications } from './environment-checks.test-support'
import {
  EngineFilesUnderTest,
  detach,
  dockerObstacle,
  images,
  kitmanImage,
  realEngineTests,
  required,
  startedMachine,
  stillDetached
} from './environments.test-support'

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

      for (const size of [program, whole]) {
        expect(size?.partial).toBe(false)
        expect(size?.peakMemoryMib).toBeGreaterThan(1024 * 0.8)
        expect(size?.peakMemoryMib).toBeLessThan(1024 * 1.2)
        expect(size?.cpuMillis).toBeGreaterThan(10_000 * 0.8)
        expect(size?.cpuMillis).toBeLessThan(10_000 * 1.2)
      }

      expect(program).toMatchObject({ name: 'busy', environment: id })
      expect(whole).toMatchObject({ environment: id, work: { kind: 'program', workUnitId: 'unit-1' } })
      expect(whole).not.toHaveProperty('name')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect(
    "starts a repository's second Environment from a snapshot of its base branch, with its tools and packages, whose Postgres answers in under 5 seconds of its restore's start",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { engine, runnerId, left } = yield* verifications
        const files = yield* EngineFilesUnderTest
        const answeredAfter: number[] = []
        let saves = 0

        /** What asks, as soon as a restored Environment for checks started, until its Postgres answers. */
        const asked = `until docker exec $(docker ps --quiet) psql --host 127.0.0.1 --username postgres --command 'select 1'; do sleep 0.05; done`
        /** When the restore of each Environment for checks began. */
        const restored = new Map<string, number>()

        const watched: EngineValue = {
          ...engine,
          save: (environment, file) =>
            Effect.tap(engine.save(environment, file), () => Effect.sync(() => void (saves += 1))),
          restore: (file, spec) =>
            Effect.gen(function* () {
              const startedAt = performance.now()
              const environment = yield* engine.restore(file, spec)

              if (environment.work.kind === 'check') restored.set(environment.id, startedAt)

              return environment
            }),
          start: environment =>
            Effect.gen(function* () {
              yield* engine.start(environment)
              const startedAt = restored.get(environment)

              if (startedAt === undefined) return
              yield* engine.run(environment, { command: ['sh', '-c', asked] }).pipe(
                Effect.flatMap(command => Effect.provideService(readCommandOutput(command), Engine, engine)),
                Effect.orDie
              )
              answeredAfter.push(performance.now() - startedAt)
            })
        }

        const snapshots = yield* makeEnvironmentSnapshots({ directory: files.snapshots })
        const { verify } = yield* verifyingOn(watched, { files, image: yield* kitmanImage, runnerId, snapshots })

        /** Notes how much of an earlier one's it meets in Docker, and leaves some there itself. */
        const setup = [
          'mkdir -p node_modules',
          'until docker info >/dev/null 2>&1; do sleep 0.1; done',
          'echo installed beside $({ docker ps --all --quiet --filter label=helper; docker network ls --quiet --filter label=helper; docker volume ls --quiet --filter label=helper; } | wc -l) >>node_modules/log',
          'docker network create --label helper helpers-$$',
          'docker volume create --label helper helper-$$',
          `docker run --detach --label helper --network helpers-$$ --volume helper-$$:/data ${CheckPostgresImage} sleep 600`
        ].join(' && ')

        const origin = yield* checkedOrigin({
          main: {
            'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { setup: '${setup}' },
  checks: { database: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['database'] }] }
})
`,
            '.gitignore': 'node_modules\n',
            '.tool-versions': 'jq 1.8.2\n'
          },
          feature: {}
        })

        const verified = Effect.suspend(() =>
          verify(checkedWork(origin, []), {
            budget: defaultBudget,
            resolveChecks: () =>
              Effect.succeed({
                checks: [
                  {
                    name: 'database',
                    command: `docker run --rm --network host ${CheckPostgresImage} psql "$POSTGRES_URL" --tuples-only --no-align --command 'select 1'`
                  },
                  { name: 'tools', command: 'jq --version' },
                  { name: 'packages', command: 'cat node_modules/log' },
                  { name: 'clean', command: 'git status --porcelain && git rev-parse HEAD' }
                ]
              })
          })
        )

        const expected = (packages: string) => [
          { name: 'database', status: 'passed', outputTail: '1\n' },
          { name: 'tools', status: 'passed', outputTail: 'jq-1.8.2\n' },
          { name: 'packages', status: 'passed', outputTail: packages },
          { name: 'clean', status: 'passed', outputTail: `${origin.feature}\n` }
        ]

        expect((yield* verified).evidence?.head.checks).toMatchObject(expected('installed beside 0\n'))
        expect(answeredAfter).toEqual([])

        const fs = yield* FileSystem.FileSystem

        yield* Effect.map(fs.readDirectory(files.snapshots, { recursive: true }), names =>
          names.some(name => name.endsWith('/about.json'))
        ).pipe(
          Effect.repeat({ until: built => built, schedule: Schedule.spaced('1 second') }),
          Effect.timeout('5 minutes')
        )

        expect((yield* verified).evidence?.head.checks).toMatchObject(
          expected('installed beside 0\ninstalled beside 0\n')
        )
        expect(answeredAfter).toHaveLength(1)

        // As for the next test, only `test:environments` measures it.
        if (required) expect(answeredAfter[0]).toBeLessThan(5000)

        expect(saves).toBe(1)
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  // A machine busy with other tests can take longer, so only `test:environments` measures it.
  if (required)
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
