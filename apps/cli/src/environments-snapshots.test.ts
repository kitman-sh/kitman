import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { dockerObstacle, realEngineTests } from './environments.test-support'
import { makeSnapshot } from './kept-snapshot.test-support'
import { snapshotRuns } from './snapshot-runs.test-support'

realEngineTests(it => {
  it.effect(
    "saves one snapshot of a repository's base branch beside its first Verification, which runs in an Environment from the image",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, answeredAfter, saves, left, project, store } = yield* snapshotRuns

        // Without the check that uses Postgres, whose image it would fetch while the snapshot is saved.
        yield* makeSnapshot({
          name: 'snapshots',
          store,
          project,
          first: made =>
            Effect.gen(function* () {
              expect(yield* verify(made, ['tools', 'packages', 'clean'])).toMatchObject([
                { name: 'tools', status: 'passed', outputTail: 'jq-1.8.2\n' },
                { name: 'packages', status: 'passed', outputTail: 'installed beside 0\n' },
                { name: 'clean', status: 'passed', outputTail: `${made.feature}\n` }
              ])
            })
        })

        expect(answeredAfter).toEqual([])
        expect(saves()).toBe(1)
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
