import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { checkedWork, smallBudget } from './environment-checks.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'
import { snapshotFrom } from './kept-snapshot.test-support'
import { verificationsBehindAuthority } from './runner-authority.test-support'
import { trustedAnswer } from './trusted-host.test-support'

// `environments-certificate.test.ts` has Node and Python accept it too: a snapshot with both takes minutes more.
realEngineTests(it => {
  it.effect(
    "has curl, git and Docker accept a certificate of the Runner's authority from a snapshot that does not hold it, and keeps the authority's key out",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { verify, snapshot, held, containers, host, digest, left } = yield* verificationsBehindAuthority({
          snapshots: true
        })

        const origin = yield* snapshotFrom(snapshot)

        const outcome = yield* verify(checkedWork(origin, []), {
          budget: smallBudget,
          resolveChecks: () =>
            Effect.succeed({
              checks: [
                { name: 'curl', command: `curl --fail --silent --show-error https://${host}/` },
                // Neither reads a variable: the system store alone has the certificate.
                { name: 'store', command: `env --ignore-environment curl -fsS https://${host}/` },
                { name: 'git', command: `git ls-remote https://${host}/repository.git refs/heads/main` },
                {
                  name: 'docker',
                  command: `docker pull --quiet ${host}/served && docker image ls --digests --format '{{.Digest}}' ${host}/served`
                }
              ]
            })
        })

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'curl', status: 'passed', outputTail: trustedAnswer },
          { name: 'store', status: 'passed', outputTail: trustedAnswer },
          { name: 'git', status: 'passed', outputTail: expect.stringMatching(/^1{40}\trefs\/heads\/main$/mu) },
          { name: 'docker', status: 'passed', outputTail: `${host}/served:latest\n${digest}\n` }
        ])

        expect(held.at(-1)).toEqual({ kind: 'check', certificate: true, key: false })

        const fromSnapshot = containers.at(-1)
        expect(fromSnapshot?.before).toMatch(/^[0-9a-f]{64} \S+\n$/u)
        expect(fromSnapshot?.after).toBe(fromSnapshot?.before)
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 1_200_000 }
  )
})
