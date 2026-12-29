import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { dockerObstacle, realEngineTests } from './environments.test-support'
import { snapshotFrom } from './kept-snapshot.test-support'
import { snapshotRuns } from './snapshot-runs.test-support'

realEngineTests(it => {
  it.effect(
    "starts a repository's Environment from a snapshot of its base branch, with its tools and packages, whose Postgres answers in under 5 seconds of its restore's start",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, answeredAfter, saves, left, onGitHub, project, store } = yield* snapshotRuns

        const origin = yield* snapshotFrom({
          name: 'snapshots',
          store,
          project,
          first: made => verify(made, ['tools'])
        })

        const savedBefore = saves()

        expect(yield* verify(origin)).toMatchObject([
          { name: 'database', status: 'passed', outputTail: '1\n' },
          { name: 'tools', status: 'passed', outputTail: 'jq-1.8.2\n' },
          { name: 'packages', status: 'passed', outputTail: 'installed beside 0\ninstalled beside 0\n' },
          { name: 'clean', status: 'passed', outputTail: `${origin.feature}\n` }
        ])
        expect(answeredAfter).toHaveLength(1)

        // It holds only on a machine that is not busy, so `test:environments` runs this file alone. GitHub's runners took
        // 13 to 23 s for a VM of the usual size, and unpack the snapshot first here.
        expect(answeredAfter[0]).toBeLessThan(onGitHub ? 60_000 : 5000)
        expect(saves()).toBe(savedBefore)
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
