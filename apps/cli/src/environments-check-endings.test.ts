import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { CheckStalled, makeCheckHistory } from '@kitman/agent-runtime/check-stall'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { decodeJsonStringSync } from '@kitman/core/json'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { EngineUnderTest } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { killDocker } from './checks-in-vm.test-support'
import { checkedWork, usesPostgres, verifications } from './environment-checks.test-support'
import {
  EgressUnderTest,
  EngineFilesUnderTest,
  dockerObstacle,
  kitmanImage,
  realEngineTests
} from './environments.test-support'

/** Says how often it ran in its Environment, after 40 lines over 20 seconds. */
const counts = `echo ran >>/var/tmp/runs
for line in $(seq 40); do echo "line $line"; sleep 0.5; done
echo "runs $(wc -l </var/tmp/runs)"`

const wholeOutput = [...Array.from({ length: 40 }, (_, line) => `line ${line + 1}`), 'runs 1', ''].join('\n')

/** Waits until `counts` has run for 2 seconds in the only Environment of a Runner. */
const countingIn = (runnerId: string) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const [environment] = yield* engine.list({ runnerId, kind: 'check' })
    const { id } = yield* Effect.fromNullishOr(environment)
    yield* engine.readFile(id, '/var/tmp/runs', 1024)

    return id
  }).pipe(
    Effect.retry(Schedule.spaced('200 millis')),
    Effect.timeout('2 minutes'),
    Effect.tap(() => Effect.sleep('2 seconds'))
  )

realEngineTests(it => {
  it.effect(
    'leaves no Environment after a Verification that is cancelled, or whose check times out',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left, sizes } = yield* verifications

        const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
          { name: 'slow', command: 'sleep 600' },
          { name: 'next', command: '! grep -lzx "60[0]" /proc/[0-9]*/cmdline' }
        ])

        const timedOut = yield* verify(work, { checkTimeout: '3 seconds' })

        expect(timedOut.evidence?.head.checks).toMatchObject([
          { name: 'slow', status: 'failed', outputTail: 'Timed out' },
          { name: 'next', status: 'passed' }
        ])
        expect(yield* left).toEqual([])

        const cancelled = { ...work, id: `${work.id}-cancelled` }
        const running = yield* Effect.forkChild(verify(cancelled))

        // The setup's size is finished once the check starts.
        yield* Effect.sync(() => sizes.some(size => size.workUnitId === cancelled.id)).pipe(
          Effect.repeat({ until: measured => measured, schedule: Schedule.spaced('100 millis') }),
          Effect.timeout('60 seconds')
        )
        expect(yield* left).toHaveLength(1)
        yield* Fiber.interrupt(running)
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    "ends a Verification's check with its whole output, run once, after its Runner is killed with SIGKILL and starts again",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const fs = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const engine = yield* Engine
        const { socket } = yield* EngineFilesUnderTest
        const { files: egress } = yield* EgressUnderTest
        const image = yield* kitmanImage
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-killed-' })
        const created = `${home}/created`
        const completion = `${home}/completion.json`
        // The Runner stops every process on this machine that is marked with the id.
        const workUnitId = `verification-${process.pid}`

        const startRunner = spawner.spawn(
          ChildProcess.make(
            process.execPath,
            [
              `${import.meta.dirname}/runner-process.fixture.ts`,
              home,
              socket,
              egress.socket,
              image,
              origin.url,
              origin.feature,
              workUnitId,
              counts,
              created,
              completion
            ],
            { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }
          )
        )

        const killed = yield* startRunner
        const environment = yield* countingIn('runner-1')
        yield* killed.kill({ killSignal: 'SIGKILL' })
        expect(yield* engine.list({ runnerId: 'runner-1', kind: 'check' })).toMatchObject([
          { id: environment, state: 'running' }
        ])

        yield* startRunner

        const completed = yield* fs
          .readFileString(completion)
          .pipe(Effect.retry(Schedule.spaced('200 millis')), Effect.timeout('3 minutes'))

        expect(decodeJsonStringSync(completed)).toMatchObject({
          workUnitId,
          outcome: { evidence: { head: { checks: [{ name: 'counts', status: 'passed', outputTail: wholeOutput }] } } }
        })
        expect(yield* fs.readFileString(created)).toBe(`${environment}\n`)
        expect(yield* engine.list({ runnerId: 'runner-1' })).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    "ends a Verification's check with its whole output, run once, after its Engine restarts",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left, runnerId } = yield* verifications

        const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [{ name: 'counts', command: counts }])

        const running = yield* Effect.forkChild(verify(work))
        yield* countingIn(runnerId)
        yield* (yield* EngineUnderTest).restart

        expect((yield* Fiber.join(running)).evidence?.head.checks).toMatchObject([
          { name: 'counts', status: 'passed', outputTail: wholeOutput }
        ])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    "runs a Verification's next check after one that ends the Environment's Docker",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left } = yield* verifications

        const outcome = yield* verify(
          checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
            { name: 'kills', command: killDocker },
            { name: 'next', command: 'cat feature.txt' }
          ])
        )

        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'kills', status: 'passed', outputTail: expect.stringMatching(/no Docker\n$/u) },
          { name: 'next', status: 'passed', outputTail: 'new\n' }
        ])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'ends a check in an Environment that makes no progress, however busy its Postgres is',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify } = yield* verifications

        const busy =
          'docker exec --detach "$(docker ps --quiet)" sh -c "while :; do :; done" && exec sleep 600 >/dev/null'

        const stalled = yield* Effect.flip(
          verify(checkedWork(yield* checkedOrigin(usesPostgres), []), {
            checkHistory: makeCheckHistory({ floor: '20 seconds' }),
            resolveChecks: () => Effect.succeed({ checks: [{ name: 'database', command: busy }] })
          })
        )

        expect(stalled).toBeInstanceOf(CheckStalled)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )
})
