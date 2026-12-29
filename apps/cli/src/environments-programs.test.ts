import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { makeCheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { buildRelayKit, RecordedActivity, rpcServer, workFor } from '@kitman/agent-runtime/kit-program.test-support'
import { kitmanBundles } from '@kitman/agent-runtime/loop-bundles'
import { programProcessExecutor, type KitWorkUnit } from '@kitman/agent-runtime/program-process'
import { journalSuccess } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import {
  dockerObstacle,
  EgressUnderTest,
  EngineFilesUnderTest,
  kitmanImage,
  realEngineTests
} from './environments.test-support'
import { compiledKitman } from './harnesses.test-support'
import { runnerProgramEnvironments } from './runner-engine'

/** The programs of a shared Runner whose `sandbox` is `vm`, with its state under the home directory of this machine. */
const sharedRunner = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const engine = yield* Engine
  const files = yield* EngineFilesUnderTest
  const { runnerId } = yield* EgressUnderTest
  const built = yield* buildRelayKit
  const server = yield* rpcServer

  const home = yield* fs.makeTempDirectoryScoped({
    directory: yield* Config.String('HOME'),
    prefix: '.kitman-test-'
  })

  const runner = {
    workRoot: `${home}/work`,
    bundleCache: `${home}/bundles`,
    kitmanConfigDir: `${home}/config`,
    authStore: `${home}/config/auth.json`
  }

  yield* fs.makeDirectory(runner.kitmanConfigDir)
  yield* fs.writeFileString(runner.authStore, 'of the Runner')
  yield* fs.writeFileString(`${home}/secret`, 'of this machine')
  yield* kitmanImage
  yield* compiledKitman(files)

  const bundles = yield* kitmanBundles({
    fetch: () => Effect.succeed(new TextDecoder().decode(built.bundle)),
    cacheDir: runner.bundleCache
  })

  /** What each process of the Runner starts with. */
  const process = Effect.gen(function* () {
    const environments = makeCheckEnvironments({ engine, runnerId, noteKey: 'note-key' })
    const programs = yield* runnerProgramEnvironments({ runnerId, engine, environments, files })
    // The Egress under test has this machine's loopback for the names under `.test`.
    const apiUrl = server.apiUrl.replace('127.0.0.1', 'kitman.test')

    return {
      environments,
      programs,
      run: (work: KitWorkUnit, { settled = false } = {}) =>
        programProcessExecutor({
          bundles,
          apiUrl,
          isSettled: () => Effect.succeed(settled),
          sandbox: { runner, backend: 'vm', environments: programs }
        })(work)
    }
  })

  return { built, engine, home, process, runner, runnerId, server }
})

realEngineTests(it => {
  it.effect(
    "runs a Loop to its Output on a shared Runner without `srt` and `docker`, over a restart that deletes the program's Environment",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { built, engine, process, runnerId, server } = yield* sharedRunner
        const first = yield* process

        const keeping = yield* Effect.forkScoped(
          first.programs.keepSpare({ isWanted: () => true, fits: Effect.succeed(true) })
        )

        yield* engine.list({ runnerId, kind: 'spare' }).pipe(
          Effect.repeat({
            until: ([spare]) => spare?.state === 'running',
            schedule: Schedule.spaced('200 millis')
          }),
          Effect.timeout('2 minutes')
        )

        const work = workFor({ digest: built.digest, mode: 'write' })
        expect(yield* first.run(work, { settled: true })).toEqual({ status: 'settled' })
        const calls = yield* server.callsUntil('Suspend')
        expect(calls.map(({ rpc, accepted }) => [rpc, accepted])).toEqual([
          ['RecordActivity', true],
          ['StartAgentStep', true],
          ['RecordActivity', true],
          ['Suspend', true]
        ])
        yield* Fiber.interrupt(keeping)

        // The next Runner finds a program of one that was killed.
        const killed = yield* Effect.forkScoped(first.run(workFor({ digest: built.digest, mode: 'hold' })))
        yield* engine
          .list({ runnerId, kind: 'program' })
          .pipe(
            Effect.repeat({ until: ([left]) => left?.state === 'running', schedule: Schedule.spaced('200 millis') }),
            Effect.timeout('2 minutes')
          )

        const second = yield* process
        yield* second.environments.sweep(() => Effect.succeed([]))
        expect(yield* engine.list({ runnerId })).toEqual([])
        expect(yield* Fiber.join(killed)).toMatchObject({ status: 'deferred' })

        const recorded = yield* Effect.forEach(
          calls.filter(({ rpc }) => rpc === 'RecordActivity'),
          ({ payload }) => Schema.decodeUnknownEffect(RecordedActivity)(payload)
        )

        const again = workFor({
          digest: built.digest,
          mode: 'write',
          attempt: 2,
          journal: {
            activities: Object.fromEntries(recorded.map(({ name, attempt, exit }) => [`${name}/${attempt}`, exit])),
            deferreds: { 'agent_work/write': journalSuccess({ text: 'written' }) }
          }
        })

        expect(yield* second.run(again, { settled: true })).toEqual({ status: 'settled' })
        expect((yield* server.callsUntil('FinishProgram')).at(-1)).toMatchObject({
          credential: again.program.credential,
          accepted: true,
          payload: { outcome: { status: 'completed', output: { text: 'written' } } }
        })
        expect(yield* engine.list({ runnerId })).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    "refuses a program a host its Loop does not declare, and this machine's home directory and the Runner's state",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { built, home, process, runner, server } = yield* sharedRunner
        const { run } = yield* process
        const port = Number(new URL(server.apiUrl).port)
        const paths = [`${home}/secret`, runner.authStore, `${runner.bundleCache}/${built.digest}.js`]

        expect(
          yield* run(
            {
              ...workFor({ digest: built.digest, mode: 'write', loop: 'prober' }),
              network: { hosts: ['declared.test'] },
              input: {
                read: paths,
                write: ['/opt/kitman-program/loop.js', '/opt/kitman/kitman/kitman'],
                ask: [
                  { host: 'declared.test', port },
                  { host: 'undeclared.test', port }
                ]
              }
            },
            { settled: true }
          )
        ).toEqual({ status: 'settled' })

        const refused = (yield* (yield* EgressUnderTest).log)
          .split('\n')
          .filter(line => line.includes('"undeclared.test"'))

        expect((yield* server.callsUntil('FinishProgram')).at(-1)?.payload).toMatchObject({
          outcome: {
            status: 'completed',
            output: {
              read: Object.fromEntries(paths.map(path => [path, false])),
              write: { '/opt/kitman-program/loop.js': false, '/opt/kitman/kitman/kitman': false },
              tmpdir: true,
              answers: { 'declared.test': expect.stringMatching(/^HTTP\/1\.1 404/u) }
            }
          }
        })
        expect(refused.map(line => decodeJsonStringSync(line))).toEqual([
          expect.objectContaining({ event: 'egress_refused', host: 'undeclared.test', port, reason: 'not_allowed' })
        ])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'reports a program that crashes with its exit code and the end of its output',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { built, process } = yield* sharedRunner

        expect(yield* (yield* process).run(workFor({ digest: built.digest, mode: 'write', loop: 'missing' }))).toEqual({
          status: 'deferred',
          crashed: {
            reason: 'it exited with code 2',
            output: expect.stringContaining('The Kit carries no Loop "missing"'),
            outputCut: false
          }
        })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )
})
