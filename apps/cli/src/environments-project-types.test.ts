import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { checkedWork, verifications } from './environment-checks.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const ResearchedProject = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.String,
    commit: Schema.String,
    steps: Schema.Array(Schema.Struct({ step: Schema.String, command: Schema.String }))
  })
)

/** An origin of the project that stands for `type` in docs/research/environments/project-types.md, at its commit. */
const researchedProject = Effect.fnUntraced(function* (type: string) {
  const fs = yield* FileSystem.FileSystem
  const file = `${import.meta.dirname}/../../../docs/research/environments/project-types/${type}.json`

  const { repository, commit, steps } = yield* Schema.decodeEffect(ResearchedProject)(yield* fs.readFileString(file))
  const url = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-project-' })
  const git = (...args: readonly string[]) => runCommand('git', ['-C', url, ...args], { timeout: '5 minutes' })

  yield* git('init', '--quiet', '--initial-branch', 'main')
  yield* git('fetch', '--quiet', repository, commit)
  yield* git('reset', '--quiet', '--hard', 'FETCH_HEAD')

  return { url, feature: commit, steps }
})

realEngineTests(it => {
  it.effect.each(['node-pnpm', 'python-uv', 'dotnet'])(
    'installs and tests the %s project of the research in an Environment with nothing set',
    (type, { skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, left } = yield* verifications
        const { steps, ...origin } = yield* researchedProject(type)

        const outcome = yield* verify({
          ...checkedWork(
            origin,
            steps.flatMap(({ step, command }) => (step === 'build' ? [] : [{ name: step, command }]))
          ),
          id: `${type}-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
        })

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'install', status: 'passed' },
          { name: 'test', status: 'passed' }
        ])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
