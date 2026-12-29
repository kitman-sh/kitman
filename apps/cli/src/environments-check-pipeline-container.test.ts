import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { machineDockerWatch } from './checks-in-vm.test-support'
import { checkedWork, verifications } from './environment-checks.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

realEngineTests(it => {
  it.effect(
    "builds and starts a pipeline check's container in its Environment, leaves none for the baseline's, and makes nothing in this machine's Docker",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left, runnerId } = yield* verifications
        const id = `pipeline-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
        const madeHere = yield* machineDockerWatch([id, runnerId])

        const origin = yield* checkedOrigin({
          main: { Dockerfile: 'FROM alpine:3.22\nRUN echo built >/built\n' },
          feature: {}
        })

        const starts =
          'docker build --quiet --tag app . >/dev/null && docker run --detach --name app --volume data:/data app sleep 600 >/dev/null && docker exec app cat /built'

        const outcome = yield* verify(
          { ...checkedWork(origin, []), id },
          {
            resolveChecks: () =>
              Effect.succeed({
                checks: [
                  { name: 'passes', command: starts, pipeline: true },
                  { name: 'fails', command: `${starts}; ! cat feature.txt`, pipeline: true },
                  { name: 'after', command: 'docker ps --all --quiet; docker volume ls --quiet' }
                ]
              })
          }
        )

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'passes', status: 'passed', outputTail: 'built\n' },
          { name: 'fails', status: 'failed', outputTail: 'built\nnew\n' },
          { name: 'after', status: 'passed', outputTail: '' }
        ])
        expect(outcome.evidence?.baseline?.checks).toMatchObject([
          { name: 'fails', status: 'passed', outputTail: expect.stringMatching(/^built\n/u) },
          { name: 'after', status: 'passed' }
        ])
        expect(yield* madeHere.made).toEqual([])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
