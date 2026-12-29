import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { EngineFilesUnderTest, dockerObstacle, images, realEngineTests } from './environments.test-support'
import { projectConfig, verifyingProject } from './environment-checks.test-support'

realEngineTests(it => {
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
})
