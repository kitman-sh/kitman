import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { dockerObstacle, realEngineTests } from './environments.test-support'
import { makeSnapshot } from './kept-snapshot.test-support'
import { verificationsBehindAuthority } from './runner-authority.test-support'

realEngineTests(it => {
  it.effect(
    "saves a snapshot that holds neither the certificate nor the key of the Runner's authority",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { snapshot, held, containers, left } = yield* verificationsBehindAuthority({ snapshots: true })
        yield* makeSnapshot(snapshot)

        // The snapshot is saved beside the check, in no set order.
        expect(held).toHaveLength(2)
        expect(held).toEqual(
          expect.arrayContaining([
            { kind: 'check', certificate: true, key: false },
            { kind: 'saved', certificate: false, key: false }
          ])
        )
        expect(containers).toEqual([{ before: '', after: '' }])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 1_200_000 }
  )
})
