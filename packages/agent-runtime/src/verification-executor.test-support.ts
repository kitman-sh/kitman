import type { ResolvedChecks, VerificationWorkUnit } from '@kitman/core'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import type { StartCheckDocker } from './check-docker'
import { runCommand } from './command'

/** A bare origin whose `main` fails `lint`, and a branch that adds a test file. */
export const forge = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-seed-' })
  const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-origin-' })
  const git = (...args: string[]) => runCommand('git', ['-C', seed, ...args])

  const commit = (message: string) =>
    git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', message)

  yield* git('init', '--initial-branch', 'main')
  yield* fs.writeFileString(`${seed}/README.md`, 'hello\n')
  yield* fs.writeFileString(`${seed}/build.sh`, 'echo built > built.txt && cat built.txt\n')
  yield* fs.makeDirectory(`${seed}/app`)
  yield* fs.writeFileString(`${seed}/app/VERSION`, '1\n')
  yield* git('add', '--all')
  yield* commit('init')
  yield* git('checkout', '-b', 'feature')
  yield* fs.writeFileString(`${seed}/feature.txt`, 'new\n')
  yield* git('add', '--all')
  yield* commit('feature')
  const revision = (yield* git('rev-parse', 'HEAD')).trim()
  const tree = (yield* git('rev-parse', 'HEAD^{tree}')).trim()
  const baselineTree = (yield* git('rev-parse', 'main^{tree}')).trim()
  yield* git('checkout', 'main')
  yield* runCommand('git', ['clone', '--bare', seed, origin])

  return { origin, seed, revision, tree, baselineTree }
})

export const work = (origin: string, revision: string): VerificationWorkUnit => ({
  kind: 'verification',
  resourceClass: 'compute',
  workspaceId: 'workspace-1',
  id: 'verification-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'verify-head',
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
  },
  repoBinding: {
    id: 'repo-1',
    provider: 'github',
    host: 'github.com',
    owner: 'kitman',
    name: 'demo',
    repositoryUrl: origin,
    defaultTargetBranch: 'main'
  },
  revision,
  checks: [
    { name: 'test', command: 'test -f feature.txt && echo ok' },
    { name: 'lint', command: 'echo "token=hunter22secret" && exit 3' },
    { name: 'version', command: 'cat VERSION', workingDirectory: 'app' }
  ]
})

export const repositoryConfig = (body: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${body})\n`

/** A base branch whose `kitman.config.ts` gives `checks` a Postgres. */
export const postgresFor = (checks: readonly string[]) => ({
  'kitman.config.ts': repositoryConfig(
    `{ checks: { ${checks.map(name => `${JSON.stringify(name)}: 'true'`).join(', ')} }, sandbox: { services: [{ kind: 'postgres', checks: ${JSON.stringify(checks)} }] } }`
  )
})

/** Kitman's selection of a verification's checks: those it was given. */
export const givenChecks = (work: VerificationWorkUnit) => Effect.succeed<ResolvedChecks>({ checks: work.checks })

/** Sets or, with `undefined`, removes a variable of this process's environment, which the Runner would hand on. */
const setRunnerEnv = (name: string, value: string | undefined) => {
  if (value === undefined) Reflect.deleteProperty(process.env, name)
  // oxlint-disable-next-line effecttsgo/process-env -- the Runner reads its own environment
  else process.env[name] = value
}

// oxlint-disable-next-line effecttsgo/process-env -- the Runner reads its own environment
const runnerEnv = (name: string) => process.env[name]

/** Runs `effect` as a Runner whose TMPDIR is `tmpdir`, which Bun does not let a test set in `process.env`. */
export const asRunnerWithTmpdir =
  (tmpdir: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...process.env, TMPDIR: tmpdir } })))
    )

/** Sets a variable of this process's environment for the scope, then restores the value it had. */
export const withRunnerEnv = (name: string, value: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = runnerEnv(name)

      setRunnerEnv(name, value)

      return previous
    }),
    previous => Effect.sync(() => setRunnerEnv(name, previous))
  )

export const withManifest = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* forge
    const clone = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-manifest-' })
    const git = (...args: string[]) => runCommand('git', ['-C', clone, ...args])

    yield* runCommand('git', ['clone', host.origin, clone])

    const gitAsKitman = (...args: string[]) =>
      git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args)

    yield* fs.makeDirectory(`${clone}/pkg`, { recursive: true })
    yield* fs.makeDirectory(`${clone}/.kitman`, { recursive: true })

    for (const [name, content] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(`${clone}/${name}`), { recursive: true })
      yield* fs.writeFileString(`${clone}/${name}`, content)
    }

    yield* git('add', '--all')
    yield* gitAsKitman('commit', '-m', 'manifest')
    yield* git('checkout', 'feature')
    yield* gitAsKitman('merge', '--no-edit', 'main')
    yield* git('push', 'origin', 'main', 'feature')

    return {
      origin: host.origin,
      revision: (yield* git('rev-parse', 'feature')).trim(),
      tree: (yield* git('rev-parse', 'feature^{tree}')).trim(),
      baselineTree: (yield* git('rev-parse', 'main^{tree}')).trim()
    }
  })

/** Stands in for the host's docker: each start is one pipeline check's daemon, stopped with its scope. */
export const fakeDaemon = () => {
  const started: Array<Parameters<StartCheckDocker>[0]> = []
  const stopped: string[] = []

  const docker: StartCheckDocker = input =>
    Effect.acquireRelease(
      Effect.sync(() => {
        started.push(input)

        return {
          container: `dind-${started.length}`,
          hostPort: 23_750 + started.length,
          ...(input.network === 'open' ? undefined : { proxy: 'http://10.0.0.2:3128' })
        }
      }),
      () => Effect.sync(() => void stopped.push(input.id))
    )

  return { docker, started, stopped }
}

export const pipelineCheck = {
  name: 'platform-quality',
  command: 'printf %s "$DOCKER_HOST"',
  pipeline: true
} as const

/**
 * A JUnit report of file `db`, as vitest writes one: a test's name holds its suites', and a suite whose setup hook
 * failed is a failed test of its own, its tests skipped.
 */
export const vitestJunitOf = (tests: Readonly<Record<string, 'passed' | 'failed' | 'skipped'>>) =>
  `<testsuite>${Object.entries(tests)
    .map(([name, outcome]) => {
      const body = { passed: '', failed: '<failure type="HookTimeoutError"/>', skipped: '<skipped/>' }[outcome]

      return `<testcase classname="db" name="${name.replaceAll('>', '&gt;')}">${body}</testcase>`
    })
    .join('')}</testsuite>`

/** A JUnit report of suite `db` with each test's outcome, as `bun test` writes one. */
export const junitOf = (tests: Readonly<Record<string, 'passed' | 'failed' | 'skipped'>>) =>
  `<testsuite>${Object.entries(tests)
    .map(([name, outcome]) => {
      const [file, test] = name.includes(' > ') ? [name.split(' > ')[0], name.split(' > ').at(-1)] : [undefined, name]
      const body = { passed: '', failed: '<failure/>', skipped: '<skipped/>' }[outcome]

      return `<testcase${file === undefined ? '' : ` file="${file}"`} classname="db" name="${test}">${body}</testcase>`
    })
    .join('')}</testsuite>`
