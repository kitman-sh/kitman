import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { EnvironmentImage } from '@kitman/agent-runtime/environment/engine'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { checkedWork, verifications } from './environment-checks.test-support'
import { EngineFilesUnderTest, dockerObstacle, images, realEngineTests } from './environments.test-support'

/** Verifies a project that holds `files`, by branch, with `checks`. */
const verifyingProject = Effect.fnUntraced(function* (
  files: Parameters<typeof checkedOrigin>[0],
  checks: Parameters<typeof checkedWork>[1]
) {
  const { verify, left } = yield* verifications
  const work = checkedWork(yield* checkedOrigin(files), [])
  const verified = verify(work, { resolveChecks: () => Effect.succeed({ checks }) })

  return { verified, left }
})

const projectConfig = (profile: string) => ({
  'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${profile})\n`
})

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

  it.effect(
    "builds a project's image once from the base branch's Dockerfile and files, whatever the change makes of them",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const fs = yield* FileSystem.FileSystem

        const dockerfile = (branch: string) =>
          [
            `FROM ${images.git}`,
            'COPY app/VERSION /project-version',
            `RUN echo of-${branch} >/project-branch && useradd --create-home --uid 1000 dev`,
            'USER dev',
            ''
          ].join('\n')

        const { verified, left } = yield* verifyingProject(
          {
            main: {
              ...projectConfig("{ network: ['mirror.gcr.io'], sandbox: { dockerfile: 'dev.Dockerfile' } }"),
              'dev.Dockerfile': dockerfile('base')
            },
            feature: { 'dev.Dockerfile': dockerfile('change'), 'app/VERSION': '2\n' }
          },
          [{ name: 'made', command: 'cat /project-branch /project-version app/VERSION && id -un' }]
        )

        const passed = [{ name: 'made', status: 'passed', outputTail: 'of-base\n1\n2\ndev\n' }]
        const outcome = yield* verified
        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject(passed)

        const directory = `${(yield* EngineFilesUnderTest).images}/projects/repo-1`

        const archives = Effect.gen(function* () {
          const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.tar'))

          return yield* Effect.forEach(names, name =>
            Effect.map(fs.stat(`${directory}/${name}`), ({ ino }) => ({ name, ino }))
          )
        })

        const kept = yield* archives
        expect(kept).toHaveLength(1)
        expect((yield* verified).evidence?.head.checks).toMatchObject(passed)
        expect(yield* archives).toEqual(kept)
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "says what a project's image is missing: glibc in Alpine, git and a normal user together, or this machine's architecture",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const refusalIn = Effect.fnUntraced(function* (main: Readonly<Record<string, string>>) {
          const { verified, left } = yield* verifyingProject({ main, feature: {} }, [{ name: 'runs', command: 'true' }])

          const { status, failureSummary } = yield* verified

          expect(status).toBe('failed')
          expect(yield* left).toEqual([])

          return failureSummary
        })

        const refusalOf = (image: EnvironmentImage) => refusalIn(projectConfig(`{ sandbox: { image: '${image}' } }`))

        expect(yield* refusalOf(images.alpine)).toMatch(
          /missing glibc.*Alpine or other musl image.*as a container in the default image/su
        )
        expect(yield* refusalOf(images.curl)).toMatch(
          /missing git and a normal user.*RUN apt-get update && apt-get install -y git\nRUN useradd .*\nUSER dev$/su
        )

        expect(
          yield* refusalIn({
            ...projectConfig("{ network: ['mirror.gcr.io'], sandbox: { dockerfile: 'dev.Dockerfile' } }"),
            'dev.Dockerfile': `FROM ${images.curl}\nRUN rm "$(command -v setsid)"\n`
          })
        ).toMatch(/missing git, a normal user.* and `setsid`\..*apt-get install -y git util-linux\n/su)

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
