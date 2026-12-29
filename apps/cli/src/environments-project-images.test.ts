import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { dockerObstacle, images, realEngineTests } from './environments.test-support'
import { verifyingProject, projectConfig } from './environment-checks.test-support'

realEngineTests(it => {
  it.effect(
    "runs a check in the image a project names by digest, with that image's tools, and names Docker as missing there",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const main = projectConfig(`{ network: ['listed.example.com'], sandbox: { image: '${images.jenkinsAgent}' } }`)

        const java = {
          name: 'java',
          command: 'command -v java && java -version && id -un && cat feature.txt && getent hosts listed.example.com'
        }

        const { verified, left } = yield* verifyingProject({ main, feature: {} }, [java])
        const outcome = yield* verified

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          {
            name: 'java',
            status: 'passed',
            outputTail: expect.stringMatching(
              /^\/opt\/java\/openjdk\/bin\/java\nopenjdk .*\njenkins\nnew\n198\.18\.0\.2 +listed\.example\.com\n$/su
            )
          }
        ])

        const needing = yield* verifyingProject({ main, feature: {} }, [{ name: 'containers', command: 'docker ps' }])

        expect(yield* needing.verified).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('The check containers needs Docker')
        })
        expect(yield* left).toEqual([])
        expect(yield* needing.left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
