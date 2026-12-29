import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { decodeJsonStringSync } from '@kitman/core/json'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { killDocker } from './checks-in-vm.test-support'
import { counts, countingIn, wholeOutput } from './counting-check.test-support'
import { checkedWork, verifications } from './environment-checks.test-support'
import {
  EgressUnderTest,
  EngineFilesUnderTest,
  dockerObstacle,
  kitmanImage,
  realEngineTests
} from './environments.test-support'

realEngineTests(it => {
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
})
