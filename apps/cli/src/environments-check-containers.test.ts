import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { CheckPostgresImage } from '@kitman/agent-runtime/check-postgres-container'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { machineDockerWatch } from './checks-in-vm.test-support'
import { checkedWork, usesPostgres, verifications } from './environment-checks.test-support'
import { dockerObstacle, images, realEngineTests } from './environments.test-support'

const tables = `docker run --rm --network host ${CheckPostgresImage} psql "$POSTGRES_URL" --tuples-only --no-align --quiet --command`

realEngineTests(it => {
  it.effect(
    "gives a Verification's checks a Postgres from Docker Hub in their Environment, empty again for the baseline, makes nothing in this machine's Docker, and refuses a registry that is not listed",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left, runnerId } = yield* verifications
        const id = `postgres-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
        const madeHere = yield* machineDockerWatch([id, runnerId])

        const outcome = yield* verify(
          { ...checkedWork(yield* checkedOrigin(usesPostgres), []), id },
          {
            resolveChecks: () =>
              Effect.succeed({
                checks: [
                  { name: 'before', command: 'wc -l <../images-at-setup' },
                  {
                    name: 'database',
                    command: `${tables} "select count(*) from pg_tables where schemaname = 'public'" && ${tables} 'create table written (at vector(3))'`
                  },
                  { name: 'again', command: `${tables} 'select count(*) from written'` },
                  { name: 'none', command: 'echo "${POSTGRES_URL-none}"' },
                  { name: 'pulled', command: 'docker image ls --digests --no-trunc' },
                  { name: 'unlisted', command: `docker pull ${images.alpine}` }
                ]
              })
          }
        )

        expect(outcome.failureSummary).toBeUndefined()

        const expected = [
          // The heading alone.
          { name: 'before', status: 'passed', outputTail: '1\n' },
          { name: 'database', status: 'passed', outputTail: '0\n' },
          { name: 'again', status: 'passed', outputTail: '0\n' },
          { name: 'none', status: 'passed', outputTail: 'none\n' },
          {
            name: 'pulled',
            status: 'passed',
            outputTail: expect.stringMatching(
              new RegExp(`^pgvector/pgvector +.*${CheckPostgresImage.split('@')[1]}`, 'mu')
            )
          },
          {
            name: 'unlisted',
            status: 'failed',
            outputTail: expect.stringMatching(
              /request to https:\/\/mirror\.gcr\.io\S+ 403 Forbidden\nDocker was refused mirror\.gcr\.io/su
            )
          }
        ]

        expect(outcome.evidence?.head.checks).toMatchObject(expected)
        expect(outcome.evidence?.baseline?.checks.slice(1, 3)).toMatchObject(expected.slice(1, 3))
        expect(yield* madeHere.made).toEqual([])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
