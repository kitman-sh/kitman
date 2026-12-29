import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { dockerObstacle, realEngineTests } from './environments.test-support'
import { lintOfKitman, onlyThePlantedFile } from './linted-repository.test-support'

realEngineTests(it => {
  it.effect(
    "lints Kitman's own repository with oxlint in srt, which finds the planted file alone, as in an Environment",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        expect(yield* lintOfKitman('srt')).toEqual(onlyThePlantedFile)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 1_200_000 }
  )
})
