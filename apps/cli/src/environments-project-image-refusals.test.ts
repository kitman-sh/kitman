import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { EnvironmentImage } from '@kitman/agent-runtime/environment/engine'
import * as Effect from 'effect/Effect'
import { dockerObstacle, images, realEngineTests } from './environments.test-support'
import { projectConfig, refusalOfProject } from './environment-checks.test-support'

realEngineTests(it => {
  it.effect(
    "says what a project's image is missing: glibc in Alpine, git and a normal user together, or this machine's architecture",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const refusalOf = (image: EnvironmentImage) =>
          refusalOfProject(projectConfig(`{ sandbox: { image: '${image}' } }`))

        expect(yield* refusalOf(images.alpine)).toMatch(
          /missing glibc.*Alpine or other musl image.*as a container in the default image/su
        )
        expect(yield* refusalOf(images.curl)).toMatch(
          /missing git and a normal user.*RUN apt-get update && apt-get install -y git\nRUN useradd .*\nUSER dev$/su
        )

        expect(yield* refusalOf(images.binfmt)).toMatch(/missing a shell.*glibc, git, a CA store and a normal user/su)

        expect(yield* refusalOf(EnvironmentImage.make(`127.0.0.1:5000/acme/dev@sha256:${'0'.repeat(64)}`))).toMatch(
          /cannot be started: .*private or loopback address/su
        )

        if (process.arch === 'x64')
          expect(yield* refusalOf(images.alpineArm64)).toMatch(/another CPU architecture.*linux\/amd64/su)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
