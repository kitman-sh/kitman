import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { dockerObstacle, images, realEngineTests } from './environments.test-support'
import { projectConfig, refusalOfProject } from './environment-checks.test-support'

realEngineTests(it => {
  it.effect(
    "says what an image built from a project's Dockerfile is missing",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        expect(
          yield* refusalOfProject({
            ...projectConfig("{ network: ['mirror.gcr.io'], sandbox: { dockerfile: 'dev.Dockerfile' } }"),
            'dev.Dockerfile': `FROM ${images.curl}\nRUN rm "$(command -v setsid)"\n`
          })
        ).toMatch(/missing git, a normal user.* and `setsid`\..*apt-get install -y git util-linux\n/su)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
