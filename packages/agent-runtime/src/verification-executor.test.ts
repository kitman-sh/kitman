import * as BunServices from '@effect/platform-bun/BunServices'
import {
  decodeJsonString,
  decodeJsonStringSync,
  encodeJsonStringSync,
  encodeUnknownJsonStringSync
} from '@kitman/core/json'
import {
  checkTests,
  PackageRegistryHosts,
  ranNoTests,
  RunFileRefused,
  testDigest,
  testOutcomes,
  testsNotRun,
  type AgentStepWorkUnit,
  type CheckTests,
  type ProfileChecks,
  type ProfileConstraints,
  type ProjectPlatform,
  type ResolvedChecks,
  type RunFileRecord,
  type VerificationWorkUnit,
  type WorkUnitOutcome
} from '@kitman/core'
import { afterEach, describe, expect, it, vi } from '@effect/vitest'
import { makeCompression, sniffCompression } from '@kitman/core/compression'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Option from 'effect/Option'
import * as Stream from 'effect/Stream'
import { tmpdir } from 'node:os'
import type { ForgeAccess } from './agent-step-executor'
import { settleCheckout } from './checkout-git'
import { checkedOrigin, checkedWork, syncWork } from './checked-origin.test-support'
import { runCommand } from './command'
import { dockerContainerRunner, type ContainerRun, type ContainerRunner } from './docker-sandbox'
import { dockerCheckDaemon, type StartCheckDocker } from './check-docker'
import type { StartCheckPostgres } from './check-postgres'
import { CheckPostgresUnavailable } from './check-postgres-container'
import { makeChecksUnderWay } from './checks-under-way'
import { CheckStalled, makeCheckHistory } from './check-stall'
import { processAlive, startsDetachedSleep, stopProcess } from './detached-process.test-support'
import { freePort, lateDockerDaemon, portOf } from './half-close.test-support'
import { commandHostProbe, probeSandboxHost } from './sandbox-host'
import { unixSocketsAllowed } from './unix-sockets.test-support'
import { resolvesKit, unlinkAlways, unlinkedWorkspace, unlinkOnce } from './unlinked-workspace.test-support'
import {
  afterFreshService,
  afterMergeRunner,
  commandFile,
  type CommandRevocations,
  redactingSecrets,
  runLocalChecks,
  sampleMetrics,
  verificationExecutor,
  type CheckRunFiles,
  type KnownEvidence
} from './verification-executor'
import { noRepositoryNetwork } from './repository-profile'
import { probeCowSupport } from './warm-bases'

/** The images pinned by digest a live check daemon needs and cannot pick for itself: `docker:*-dind-rootless`, `registry:3`. */
const [checkDaemonImage, checkRegistryImage] = await Effect.runPromise(
  Effect.all([
    Config.option(Config.String('KITMAN_TEST_CHECK_DOCKER_IMAGE')),
    Config.option(Config.String('KITMAN_TEST_CHECK_REGISTRY_IMAGE'))
  ]).pipe(Effect.map(images => images.map(Option.getOrUndefined)))
)

/** `/dev/shm` where it is another filesystem than the temporary directory, as a Runner's root under `$HOME` can be. */
const otherFilesystem = '/dev/shm'

const checkoutsOnOtherFilesystem = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const [other, temporary] = yield* Effect.all([fs.stat(otherFilesystem), fs.stat(tmpdir())])

    return other.dev !== temporary.dev
  }).pipe(
    Effect.orElseSucceed(() => false),
    Effect.provide(BunServices.layer)
  )
)

/** A bare origin whose `main` fails `lint`, and a branch that adds a test file. */
const forge = Effect.gen(function* () {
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

const work = (origin: string, revision: string): VerificationWorkUnit => ({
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

/** Stands in for srt-step: records the settings and the registry it is given, then runs the command on this host. */
const recordingSrtStep = (rootDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-step-' })
    const config = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-config-' })
    const bundleCache = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-bundles-' })
    const script = `${dir}/srt-step`

    // Arguments: --settings <file> --secrets <registry> -- <command...>
    yield* fs.writeFileString(
      script,
      `cp "$2" ${dir}/settings.json; cp "$4" ${dir}/registry.json; printf %s "$4" > ${dir}/registry-path; KITMAN_TEST_REGISTRY="$4"; export KITMAN_TEST_REGISTRY; shift 5; exec "$@"\n`
    )

    return {
      sandbox: {
        backend: 'srt' as const,
        srtCommand: ['sh', '-c', 'exit 99'] as const,
        srtStepCommand: ['sh', script] as const,
        apiUrl: 'https://kitman.test',
        runner: { workRoot: rootDir, bundleCache, kitmanConfigDir: config, authStore: `${config}/auth.json` }
      },
      settings: fs.readFileString(`${dir}/settings.json`).pipe(Effect.flatMap(decodeJsonString)),
      registry: fs.readFileString(`${dir}/registry.json`).pipe(Effect.flatMap(decodeJsonString)),
      registryPath: fs.readFileString(`${dir}/registry-path`)
    }
  })

const apiTokenAt = { scope: 'team' as const, hosts: ['api.example.test'], version: 'v1' }

describe('building a train', () => {
  const trained = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const host = yield* forge
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-train-replica-' })
    const clone = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-train-author-' })
    yield* runCommand('git', ['clone', '--quiet', host.origin, clone])

    const git = (...args: readonly string[]) =>
      runCommand('git', ['-C', clone, '-c', 'user.name=Ada', '-c', 'user.email=ada@kitman.test', ...args])

    /** Pushes a branch from main that writes `file`, and gives its head. */
    const pushed = (branch: string, file: string, content: string) =>
      Effect.gen(function* () {
        yield* git('checkout', '--quiet', '-B', branch, 'origin/main')
        yield* fs.writeFileString(`${clone}/${file}`, content)
        yield* git('add', '--all')
        yield* git('commit', '--quiet', '-m', branch)
        yield* git('push', '--quiet', '--force', 'origin', branch)

        return (yield* git('rev-parse', 'HEAD')).trim()
      })

    const build = (heads: readonly string[]) =>
      verificationExecutor({ rootDir, known: () => Effect.die('no checks to look up') })({
        ...work(host.origin, 'origin/main'),
        checks: [],
        resourceClass: 'io',
        train: { branch: 'kitman/train/main', target: 'main', heads }
      })

    const atOrigin = (...args: readonly string[]) =>
      Effect.map(runCommand('git', ['-C', host.origin, ...args]), text => text.trim())

    return { pushed, build, atOrigin, main: yield* atOrigin('rev-parse', 'main') }
  })

  it.effect('merges the heads in order onto the target, leaves the one that conflicts, and pushes the rest', () =>
    Effect.gen(function* () {
      const { pushed, build, atOrigin, main } = yield* trained
      const one = yield* pushed('one', 'shared.txt', 'one')
      const clash = yield* pushed('clash', 'shared.txt', 'clash')
      const two = yield* pushed('two', 'two.txt', 'two')
      const gone = 'd'.repeat(40)
      const outcome = yield* build([one, clash, gone, two])
      const train = outcome.evidence?.train
      const tip = yield* atOrigin('rev-parse', 'kitman/train/main')

      expect(outcome.status).toBe('completed')
      expect(train).toEqual({
        target: main,
        revision: tip,
        cars: [
          { head: one, revision: yield* atOrigin('rev-parse', 'kitman/train/main~1') },
          { head: two, revision: tip }
        ],
        left: [
          { head: clash, reason: 'conflicts', files: ['shared.txt'] },
          { head: gone, reason: 'missing' }
        ]
      })
      expect(yield* atOrigin('show', `${tip}:shared.txt`)).toBe('one')
      expect(yield* atOrigin('show', `${tip}:two.txt`)).toBe('two')
      // Only the train's own branch moved.
      expect(yield* atOrigin('rev-parse', 'main')).toBe(main)
      expect(yield* atOrigin('rev-parse', 'clash')).toBe(clash)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('replaces the train before it, and pushes nothing when every head was left', () =>
    Effect.gen(function* () {
      const { pushed, build, atOrigin, main } = yield* trained
      yield* build([yield* pushed('one', 'one.txt', 'one')])
      const second = yield* build([yield* pushed('two', 'two.txt', 'two')])
      const tip = yield* atOrigin('rev-parse', 'kitman/train/main')

      expect(second.evidence?.train?.revision).toBe(tip)
      expect(yield* atOrigin('ls-tree', '--name-only', tip)).not.toContain('one.txt')

      const nothing = yield* build(['e'.repeat(40)])

      expect(nothing.evidence?.train).toMatchObject({ target: main, revision: main, cars: [] })
      expect(yield* atOrigin('rev-parse', 'kitman/train/main')).toBe(tip)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('resolving', () => {
  const resolving = (origin: string, revisions: readonly string[]) =>
    ({
      ...work(origin, 'origin/main'),
      checks: [],
      resolve: { revisions }
    }) satisfies VerificationWorkUnit

  it.effect('resolves each revision to the commit it names after a fetch, running no checks', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-resolve-replica-' })
      const main = (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim()

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.die('no checks to look up') })(
        resolving(host.origin, ['origin/main', 'origin/feature', host.revision.slice(0, 12)])
      )

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(outcome.evidence?.resolved).toEqual({ commits: [main, host.revision, host.revision] })
      expect(outcome.evidence?.head.checks).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails, naming it, when a revision names no commit', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-resolve-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })(
        resolving(host.origin, ['origin/main', 'origin/gone'])
      )

      expect(outcome).toMatchObject({ status: 'failed' })
      expect(outcome.failureSummary).toContain('`origin/gone` names no commit')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('reading versions', () => {
  it.effect('reads the tags on origin, a tag pushed since the clone too, and which of them the revision reaches', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-versions-replica-' })
      const git = (...args: string[]) => runCommand('git', ['-C', host.origin, ...args])
      const main = (yield* git('rev-parse', 'main')).trim()
      const executor = verificationExecutor({ rootDir, known: () => Effect.die('no checks to look up') })
      const reading = { ...work(host.origin, 'origin/main'), checks: [], versions: {} } satisfies VerificationWorkUnit

      expect((yield* executor(reading)).evidence?.versions?.next).toEqual({
        major: '1.0.0',
        minor: '0.1.0',
        patch: '0.0.1'
      })

      yield* git('tag', 'v0.4.0', 'main')
      yield* git('tag', 'v0.4.1', host.revision)

      const outcome = yield* executor({ ...reading, id: 'verification-2' })

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(outcome.evidence?.versions).toEqual({
        revision: main,
        previous: { tag: 'v0.4.0', version: '0.4.0', revision: main },
        // Tagged on the feature branch off main, so it already holds main.
        containedIn: { tag: 'v0.4.1', version: '0.4.1', revision: host.revision },
        next: { major: 'v1.0.0', minor: 'v0.5.0' },
        taken: { patch: 'v0.4.1' }
      })

      // A tag deleted on origin no longer counts, though the shared clone fetched it before.
      yield* git('tag', '--delete', 'v0.4.1')

      expect((yield* executor({ ...reading, id: 'verification-3' })).evidence?.versions).toEqual({
        revision: main,
        previous: { tag: 'v0.4.0', version: '0.4.0', revision: main },
        next: { major: 'v1.0.0', minor: 'v0.5.0', patch: 'v0.4.1' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('comparing', () => {
  const comparing = (origin: string, base: string, head: string) =>
    ({ ...work(origin, 'origin/main'), checks: [], compare: { base, head } }) satisfies VerificationWorkUnit

  it.effect('reads what each revision has that the other lacks, against a tag pushed since the clone', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-compare-replica-' })
      const git = (...args: string[]) => runCommand('git', ['-C', host.origin, ...args])
      const main = (yield* git('rev-parse', 'main')).trim()
      const executor = verificationExecutor({ rootDir, known: () => Effect.die('no checks to look up') })

      yield* executor({ ...comparing(host.origin, 'origin/main', 'origin/main'), id: 'verification-0' })
      yield* git('tag', 'v1.0.0', 'main')

      const outcome = yield* executor(comparing(host.origin, 'v1.0.0', 'origin/feature'))

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(outcome.evidence?.history).toEqual({
        base: main,
        head: host.revision,
        mergeBase: main,
        ahead: { commits: [host.revision], firstParent: [host.revision], messages: ['feature'] },
        behind: { commits: [], firstParent: [], messages: [] }
      })
      expect(outcome.evidence?.head.checks).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails, naming it, when a revision names no commit', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-compare-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })(
        comparing(host.origin, 'origin/main', 'origin/gone')
      )

      expect(outcome).toMatchObject({ status: 'failed' })
      expect(outcome.failureSummary).toContain('`origin/gone` names no commit')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

const repositoryConfig = (body: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${body})\n`

/** A base branch whose `kitman.config.ts` gives `checks` a Postgres. */
const postgresFor = (checks: readonly string[]) => ({
  'kitman.config.ts': repositoryConfig(
    `{ sandbox: { services: [{ kind: 'postgres', checks: ${JSON.stringify(checks)} }] } }`
  )
})

/** Kitman's selection of a verification's checks: those it was given. */
const givenChecks = (work: VerificationWorkUnit) => Effect.succeed<ResolvedChecks>({ checks: work.checks })

describe('deploying', () => {
  /**
   * An origin whose `main` holds `main` as `.kitman/deploy`, which its `kitman.config.ts` declares as its deploy command
   * unless `declared` is false, and is tagged `v2`; null holds none.
   */
  const deployForge = (scripts: { readonly main: string | null; readonly declared?: boolean }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-seed-' })
      const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-origin-' })
      const git = (...args: string[]) => runCommand('git', ['-C', seed, ...args])

      yield* git('init', '--initial-branch', 'main')

      if (scripts.main !== null) {
        yield* fs.makeDirectory(`${seed}/.kitman`, { recursive: true })
        yield* fs.writeFileString(`${seed}/.kitman/deploy`, scripts.main)
        yield* fs.chmod(`${seed}/.kitman/deploy`, 0o755)

        if (scripts.declared !== false)
          yield* fs.writeFileString(
            `${seed}/kitman.config.ts`,
            repositoryConfig("{ commands: { deploy: '.kitman/deploy' } }")
          )
      }

      yield* fs.writeFileString(`${seed}/README.md`, 'main\n')
      yield* git('add', '--all')
      yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', 'main')
      yield* git('tag', 'v2')
      yield* runCommand('git', ['clone', '--bare', seed, origin])

      return origin
    })

  const deploying = (origin: string) =>
    ({
      ...work(origin, 'origin/main'),
      checks: [],
      deploy: { tag: 'v2', previousTag: 'v1', runsScript: true }
    }) satisfies VerificationWorkUnit

  const deploy = (
    origin: string,
    runner: {
      readonly deploys?: boolean
      readonly toldToRun?: boolean
      readonly deploySecrets?: Readonly<Record<string, string>>
    } = {}
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-replica-' })
      const deployed = deploying(origin)

      const work =
        runner.deploySecrets === undefined
          ? deployed
          : { ...deployed, deploy: { ...deployed.deploy, deploySecrets: runner.deploySecrets } }

      return yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up'),
        threadBudget: 3,
        ...(runner.deploys === false ? undefined : { runsDeployScripts: true })
      })(runner.toldToRun === false ? { ...work, deploy: { tag: 'v2', previousTag: 'v1' } } : work)
    })

  const script = (body: string) => `#!/bin/sh\n${body}\n`

  it.live('finds no deploy command on the base branch head, and runs nothing', () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(yield* deployForge({ main: null }))

      expect(outcome).toMatchObject({ status: 'completed', evidence: { deployed: { status: 'none' } } })
      expect(outcome.evidence?.deployed).not.toHaveProperty('exitCode')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('runs no .kitman/deploy its kitman.config.ts does not declare', () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(yield* deployForge({ main: script('exit 0'), declared: false }))

      expect(outcome.evidence?.deployed?.status).toBe('none')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("runs the base branch head's script with the tag and previous tag, its exit code naming the outcome", () =>
    Effect.gen(function* () {
      const origin = yield* deployForge({
        main: script(
          'echo "args $1 $2"; cat README.md; echo "kitman-deploy: rolled_back v2 failed verify; rolled back to v1"; exit 2'
        )
      })

      const outcome = yield* deploy(origin)

      expect(outcome.evidence?.deployed).toEqual({
        status: 'rolled_back',
        exitCode: 2,
        detail: 'v2 failed verify; rolled back to v1'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("gives the script its target's Secrets as values, and keeps them out of what it reports", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const kept = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-kept-' })}/token`

      const origin = yield* deployForge({
        main: script(`printf %s "$NPM_TOKEN" > '${kept}'; echo "kitman-deploy: deployed with $NPM_TOKEN"`)
      })

      const outcome = yield* deploy(origin, { deploySecrets: { NPM_TOKEN: 'sekrit-value-123' } })

      expect(yield* fs.readFileString(kept)).toBe('sekrit-value-123')
      expect(outcome.evidence?.deployed).toMatchObject({ status: 'deployed', exitCode: 0 })
      expect(encodeUnknownJsonStringSync(outcome)).not.toContain('sekrit-value-123')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("fails, running nothing, a deploy whose target's Secret has a name Kitman sets", () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(yield* deployForge({ main: script('exit 0') }), {
        deploySecrets: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-planted' }
      })

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toContain('CLAUDE_CODE_OAUTH_TOKEN')
      expect(outcome.evidence?.deployed).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('runs the script with the thread budget over the Runner’s own values', () =>
    Effect.gen(function* () {
      yield* withRunnerEnv('GOMAXPROCS', '64')

      const outcome = yield* deploy(
        yield* deployForge({
          main: script(
            'echo "kitman-deploy: deployed $GOMAXPROCS $RAYON_NUM_THREADS $UV_THREADPOOL_SIZE $VITEST_MAX_WORKERS"'
          )
        })
      )

      expect(outcome.evidence?.deployed).toEqual({ status: 'deployed', exitCode: 0, detail: '3 3 3 3' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("takes the outcome from the exit code, not from what the script's last line says", () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(
        yield* deployForge({ main: script('echo "kitman-deploy: deployed all good"; exit 1') })
      )

      expect(outcome.evidence?.deployed).toMatchObject({ status: 'failed', exitCode: 1, detail: 'all good' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names a release candidate the script published and did not deploy published', () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(
        yield* deployForge({
          main: script('echo "kitman-deploy: published $1 to npm under next; production was not deployed"')
        })
      )

      expect(outcome.evidence?.deployed).toEqual({
        status: 'published',
        exitCode: 0,
        detail: 'v2 to npm under next; production was not deployed'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names exit 4 export_failed only when the script reports it, even with stderr after its line', () =>
    Effect.gen(function* () {
      const reported = yield* deploy(
        yield* deployForge({
          main: script(
            'echo "kitman-deploy: export_failed $1 deployed, but its export failed"; echo "push rejected" >&2; exit 4'
          )
        })
      )

      expect(reported.evidence?.deployed).toEqual({
        status: 'export_failed',
        exitCode: 4,
        detail: 'v2 deployed, but its export failed'
      })

      const indented = yield* deploy(
        yield* deployForge({
          main: script('echo "  kitman-deploy: export_failed $1 deployed, but its export failed"; exit 4')
        })
      )

      expect(indented.evidence?.deployed).toEqual(reported.evidence?.deployed)

      const unreported = yield* deploy(yield* deployForge({ main: script('echo "no such target"; exit 4') }))

      expect(unreported.evidence?.deployed).toMatchObject({ status: 'failed', exitCode: 4 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names an unknown exit code failed, with the redacted end of its output when it printed no last line', () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(
        yield* deployForge({ main: script('echo "token=hunter22secret"; echo "it broke"; exit 7') })
      )

      expect(outcome.evidence?.deployed).toMatchObject({ status: 'failed', exitCode: 7 })
      expect(outcome.evidence?.deployed?.detail).toContain('exit code 7')
      expect(outcome.evidence?.deployed?.detail).toContain('it broke')
      expect(outcome.evidence?.deployed?.detail).not.toContain('hunter22secret')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('names a script that does not exit in time failed, with the end of what it printed before then', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* deployForge({ main: script('echo "backed up the database"; sleep 30') })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up'),
        runsDeployScripts: true,
        deployTimeout: '2 seconds'
      })(deploying(origin))

      expect(outcome.evidence?.deployed).toMatchObject({ status: 'failed' })
      expect(outcome.evidence?.deployed).not.toHaveProperty('exitCode')
      expect(outcome.evidence?.deployed?.detail).toContain(
        'The deploy command did not exit in time: backed up the database'
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('hands a found script back, running nothing, unless the deploy tells this Runner and it runs scripts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const marks = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-marks-' })
      const origin = yield* deployForge({ main: script(`touch ${marks}/ran`) })

      for (const runner of [{ toldToRun: false }, { deploys: false }]) {
        const outcome = yield* deploy(origin, runner)

        expect(outcome).toMatchObject({ status: 'completed', evidence: { deployScriptFound: true } })
        expect(outcome.evidence).not.toHaveProperty('deployed')
      }

      expect(yield* fs.exists(`${marks}/ran`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('answers none on any Runner for a repository without one', () =>
    Effect.gen(function* () {
      for (const runner of [{ toldToRun: false }, { deploys: false }]) {
        const outcome = yield* deploy(yield* deployForge({ main: null }), runner)

        expect(outcome.evidence?.deployed?.status).toBe('none')
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('deploying from the released tag', () => {
  const declaresDeploy = repositoryConfig("{ commands: { deploy: '.kitman/deploy' } }")

  /** Commits the script that says it is `says`, under `config`, to the origin's `main`, tagged `tag` when given. */
  const releasing = (origin: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-released-seed-' })
      const git = (...args: string[]) => runCommand('git', ['-C', seed, ...args])

      yield* git('init', '--initial-branch', 'main')
      yield* git('remote', 'add', 'origin', origin)
      yield* fs.makeDirectory(`${seed}/.kitman`)

      return ({ says, tag, config }: { readonly says: string; readonly tag?: string; readonly config?: string }) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(`${seed}/kitman.config.ts`, config ?? declaresDeploy)
          yield* fs.writeFileString(
            `${seed}/.kitman/deploy`,
            `#!/bin/sh\necho "kitman-deploy: deployed ${says} got $1 after $2"\n`
          )
          yield* fs.chmod(`${seed}/.kitman/deploy`, 0o755)
          yield* git('add', '--all')
          yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '--quiet', '-m', says)

          if (tag !== undefined)
            yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'tag', '-f', '-m', tag, tag)
          yield* git(
            'push',
            '--quiet',
            '--force',
            '--follow-tags',
            'origin',
            'main',
            ...(tag === undefined ? [] : [tag])
          )

          return (yield* git('rev-parse', 'HEAD')).trim()
        })
    })

  const emptyOrigin = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-released-origin-' })

    yield* runCommand('git', ['init', '--bare', '--initial-branch', 'main', origin])

    return origin
  })

  const replica = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-released-replica-' })
  })

  type Released = NonNullable<NonNullable<VerificationWorkUnit['deploy']>['released']>

  /** Both Steps that deploy: `runDeploy`'s, and the Deploy Loop's `command`. */
  const deploySteps = {
    deploy: (released: Released) => ({
      deploy: { tag: released.deployed.tag, previousTag: 'v0', runsScript: true as const, released }
    }),
    command: (released: Released) => ({ command: { run: 'deploy', args: [released.deployed.tag, 'v0'], released } })
  }

  const deployFrom = (
    origin: string,
    rootDir: string,
    step: keyof typeof deploySteps,
    released: Released
  ): Effect.Effect<WorkUnitOutcome, Error, BunServices.BunServices> =>
    verificationExecutor({ rootDir, known: () => Effect.die('no checks to look up'), runsDeployScripts: true })({
      ...work(origin, 'origin/main'),
      checks: [],
      ...deploySteps[step](released)
    })

  const said = ({ evidence }: WorkUnitOutcome) =>
    evidence?.deployed?.detail ??
    (evidence?.commanded?.status === 'exited'
      ? evidence.commanded.lastLine.replace('kitman-deploy: deployed ', '')
      : undefined)

  for (const step of ['deploy', 'command'] as const) {
    describe(`by a ${step} Step`, () => {
      it.live('ignores a changed script and config on the base branch', () =>
        Effect.gen(function* () {
          const origin = yield* emptyOrigin
          const release = yield* releasing(origin)
          const v1 = { tag: 'v1', revision: yield* release({ says: 'the script of v1', tag: 'v1' }) }

          yield* release({ says: 'the changed script', config: 'not a config' })

          expect(said(yield* deployFrom(origin, yield* replica, step, { deployed: v1, script: v1 }))).toBe(
            'the script of v1 got v1 after v0'
          )
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('runs a rollback with a newer script tag, the older tag its argument', () =>
        Effect.gen(function* () {
          const origin = yield* emptyOrigin
          const release = yield* releasing(origin)
          const v1 = { tag: 'v1', revision: yield* release({ says: 'the script of v1', tag: 'v1' }) }
          const v2 = { tag: 'v2', revision: yield* release({ says: 'the script of v2', tag: 'v2' }) }

          yield* release({ says: 'the changed script' })

          expect(said(yield* deployFrom(origin, yield* replica, step, { deployed: v1, script: v2 }))).toBe(
            'the script of v2 got v1 after v0'
          )
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live(
        'refuses a tag moved since its Release, naming both commits, also where the Runner holds the old tag',
        () =>
          Effect.gen(function* () {
            const origin = yield* emptyOrigin
            const rootDir = yield* replica
            const release = yield* releasing(origin)
            const v1 = { tag: 'v1', revision: yield* release({ says: 'the script of v1', tag: 'v1' }) }
            const v2 = { tag: 'v2', revision: yield* release({ says: 'the script of v2', tag: 'v2' }) }

            expect((yield* deployFrom(origin, rootDir, step, { deployed: v1, script: v2 })).status).toBe('completed')

            const moved = yield* release({ says: 'other code', tag: 'v1' })

            for (const released of [
              { deployed: v1, script: v1 },
              { deployed: v1, script: v2 },
              { deployed: v2, script: v1 }
            ]) {
              const outcome = yield* deployFrom(origin, rootDir, step, released)

              expect(outcome).toMatchObject({ status: 'failed', failureClass: 'DeployRefused' })
              expect(outcome.failureSummary).toContain(v1.revision)
              expect(outcome.failureSummary).toContain(moved)
            }
          }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('refuses a released tag the repository no longer has', () =>
        Effect.gen(function* () {
          const origin = yield* emptyOrigin
          const release = yield* releasing(origin)
          const v1 = { tag: 'v1', revision: yield* release({ says: 'the script of v1', tag: 'v1' }) }

          yield* runCommand('git', ['-C', origin, 'tag', '--delete', 'v1'])

          const outcome = yield* deployFrom(origin, yield* replica, step, { deployed: v1, script: v1 })

          expect(outcome).toMatchObject({ status: 'failed', failureClass: 'DeployRefused' })
          expect(outcome.failureSummary).toContain('v1')
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live(
        'runs nothing when the config at the script tag does not evaluate, and says a newer one can be chosen',
        () =>
          Effect.gen(function* () {
            const origin = yield* emptyOrigin
            const release = yield* releasing(origin)
            const broken = "throw new Error('no such preset')\nexport default {}\n"
            const v1 = { tag: 'v1', revision: yield* release({ says: 'v1', tag: 'v1', config: broken }) }
            const v2 = { tag: 'v2', revision: yield* release({ says: 'the script of v2', tag: 'v2' }) }
            const rootDir = yield* replica

            const outcome = yield* deployFrom(origin, rootDir, step, { deployed: v1, script: v1 })

            expect(outcome).toMatchObject({ status: 'failed', failureClass: 'DeployRefused' })
            expect(outcome.failureSummary).toContain('no such preset')
            expect(outcome.failureSummary).toContain('scriptTag')

            expect(said(yield* deployFrom(origin, rootDir, step, { deployed: v1, script: v2 }))).toBe(
              'the script of v2 got v1 after v0'
            )
          }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )
    })
  }
})

describe('measuring', () => {
  const measured = (
    origin: string,
    revision: string,
    log: string,
    plan: { command: string; prepare?: string },
    calibrate: boolean
  ) =>
    ({
      ...work(origin, revision),
      checks: [],
      measure: {
        base: 'origin/main',
        plan: { ...plan, warmup: 1, metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] },
        samples: 2,
        calibrate
      }
    }) satisfies VerificationWorkUnit

  const side = (log: string) =>
    `if [ -f feature.txt ]; then echo head >> ${log}; else echo base >> ${log}; fi; echo '{"queries": 7}'`

  it('reads CPU time from times and the numbers of a JSON last line', () => {
    expect(
      sampleMetrics('noise\n{"queries": 7, "rss_mb": 12.5}\n\n__kitman_times__\n0m0.010s 0m0.000s\n0m1.250s 0m0.250s\n')
    ).toEqual({
      queries: 7,
      rss_mb: 12.5,
      cpu_ms: 1500
    })
    expect(sampleMetrics('not json\n__kitman_times__\n0m0s 0m0s\n1m0.000s 0m0.000s')).toEqual({ cpu_ms: 60_000 })
  })

  it('reads peak memory where the Runner has a time program', () => {
    expect(
      sampleMetrics('{"queries": 7}\n\n__kitman_times__\n0m0s 0m0s\n0m1.000s 0m0.000s\n__kitman_peak_rss_kb__ 20480\n')
    ).toEqual({ queries: 7, cpu_ms: 1000, peak_rss_kb: 20_480 })
    // A benchmark cannot print over what the host measures.
    expect(
      sampleMetrics(
        '{"wall_ms": -1, "cpu_ms": -1, "peak_rss_kb": 1, "queries": 7}\n__kitman_times__\n0m0s 0m0s\n0m1.000s 0m0.000s\n'
      )
    ).toEqual({ queries: 7, cpu_ms: 1000 })
  })

  it.effect(
    'interleaves base and head samples after the warmup, and measures the base against itself when calibrating',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-measure-replica-' })
        const log = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-measure-log-' })}/sides`
        const executor = verificationExecutor({ rootDir, known: () => Effect.succeed([]) })

        const outcome = yield* executor(
          measured(host.origin, host.revision, log, { command: side(log), prepare: `echo prepared >> ${log}` }, true)
        )

        expect((yield* fs.readFileString(log)).trim().split('\n')).toEqual([
          'prepared',
          'prepared',
          'base',
          'head',
          'base',
          'head',
          'base',
          'base',
          'base',
          'head',
          'base'
        ])
        expect(outcome.status).toBe('completed')
        const measurement = outcome.evidence?.measurement

        expect(measurement?.base).toHaveLength(2)
        expect(measurement?.head).toHaveLength(2)
        expect(measurement?.baseAgain).toHaveLength(2)
        expect(measurement?.head[0]).toMatchObject({ queries: 7 })
        // Only a host with a `time` program measures peak memory.
        const { peak_rss_kb: peak, ...sample } = measurement?.head[0] ?? {}

        expect(Object.keys(sample).toSorted()).toEqual(['cpu_ms', 'queries', 'wall_ms'])
        expect(peak === undefined || peak > 0).toBe(true)
        expect(outcome.evidence?.head).toMatchObject({ revision: host.revision, tree: host.tree, checks: [] })

        const uncalibrated = yield* executor(measured(host.origin, host.revision, log, { command: side(log) }, false))

        expect(uncalibrated.evidence?.measurement?.baseAgain).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails the measurement when a sample exits non-zero', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-measure-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })(
        measured(host.origin, host.revision, '/dev/null', { command: 'test -f feature.txt' }, false)
      )

      expect(outcome).toMatchObject({ status: 'failed' })
      expect(outcome.failureSummary).toMatch(/^A base sample failed/)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

/** Sets or, with `undefined`, removes a variable of this process's environment, which the Runner would hand on. */
const setRunnerEnv = (name: string, value: string | undefined) => {
  if (value === undefined) Reflect.deleteProperty(process.env, name)
  // oxlint-disable-next-line effecttsgo/process-env -- the Runner reads its own environment
  else process.env[name] = value
}

// oxlint-disable-next-line effecttsgo/process-env -- the Runner reads its own environment
const runnerEnv = (name: string) => process.env[name]

/** Runs `effect` as a Runner whose TMPDIR is `tmpdir`, which Bun does not let a test set in `process.env`. */
const asRunnerWithTmpdir =
  (tmpdir: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...process.env, TMPDIR: tmpdir } })))
    )

/** Sets a variable of this process's environment for the scope, then restores the value it had. */
const withRunnerEnv = (name: string, value: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = runnerEnv(name)

      setRunnerEnv(name, value)

      return previous
    }),
    previous => Effect.sync(() => setRunnerEnv(name, previous))
  )

/** Stands in for the docker CLI: an \`exec\` runs its command on this host with only the variables it forwards by name. */
const fakeDocker = `#!/usr/bin/env bun
const args = process.argv.slice(2)
if (args[0] !== 'exec') process.exit(0)
const env = { PATH: process.env.PATH }
let at = 1
for (; at < args.length; at++) {
  if (args[at] === '--interactive') continue
  if (args[at] === '--workdir') { at++; continue }
  if (args[at] !== '--env') break
  const name = args[++at]
  if (process.env[name] !== undefined) env[name] = process.env[name]
}
const ran = Bun.spawnSync(['sh', '-c', args.at(-1)], { env, stdout: 'inherit', stderr: 'inherit' })
process.exit(ran.exitCode)
`

describe('verificationExecutor', () => {
  it.effect('runs a check again whose evidence is from a checkout set up another way (KIT-1238)', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const check = { name: 'test', command: 'echo ok' }

      const verified = (setup: string | undefined) =>
        Effect.map(
          verificationExecutor({
            rootDir,
            known: (_, trees) =>
              Effect.succeed(trees.map(tree => ({ tree, ...check, ...(setup === undefined ? undefined : { setup }) })))
          })({ ...work(host.origin, host.revision), checks: [check] }),
          ({ evidence }) => ({
            checks: evidence?.head.checks,
            setup: evidence !== undefined && 'setup' in evidence.head ? evidence.head.setup : undefined
          })
        )

      const again = yield* verified('another setup')

      expect(again.checks).toMatchObject([{ name: 'test', status: 'passed' }])
      expect((yield* verified(again.setup)).checks).toEqual([])
      expect((yield* verified(undefined)).checks).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'records a check whose directory a checkout lacks, or is a file there, as one that could not start, and runs the rest (KIT-444)',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

        const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
          ...work(host.origin, host.revision),
          checks: [
            { name: 'example', command: 'echo ran', workingDirectory: 'examples/new' },
            { name: 'file', command: 'echo ran', workingDirectory: 'feature.txt' },
            { name: 'test', command: 'test -f feature.txt && echo ok' }
          ]
        })

        expect(outcome.status).toBe('completed')
        expect(outcome.evidence?.head.checks).toMatchObject([
          {
            name: 'example',
            status: 'failed',
            exitCode: 127,
            outputTail: 'No directory examples/new in this checkout'
          },
          { name: 'file', status: 'failed', exitCode: 127, outputTail: 'No directory feature.txt in this checkout' },
          { name: 'test', status: 'passed' }
        ])
        expect(outcome.evidence?.baseline?.checks).toMatchObject([
          { name: 'example', status: 'failed', exitCode: 127 },
          { name: 'file', status: 'failed', exitCode: 127 },
          { name: 'test', status: 'failed' }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("names the target's head and the green commits that have the head's tree, on the forge alone or not", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const git = (...args: readonly string[]) => runCommand('git', ['-C', host.origin, ...args])
      const main = (yield* git('rev-parse', 'main')).trim()

      // A train's commit whose branch another train has replaced: no branch holds it, and a clone does not fetch it.
      const train = (yield* git(
        '-c',
        'user.name=Kitman',
        '-c',
        'user.email=kitman@example.test',
        'commit-tree',
        host.tree,
        '-p',
        main,
        '-m',
        'train'
      )).trim()

      yield* git('config', 'uploadpack.allowAnySHA1InWant', 'true')

      const asked: unknown[] = []

      const proved = (greenCommits: readonly string[], checks: VerificationWorkUnit['checks']) =>
        verificationExecutor({
          rootDir,
          resolveChecks: () => Effect.succeed({ checks, greenCommits }),
          known: (_work, trees, at) =>
            Effect.sync(() => void asked.push(at)).pipe(
              Effect.as(checks.flatMap(({ name, command }) => trees.map(tree => ({ tree, name, command }))))
            )
        })({ ...work(host.origin, host.revision), baseline: 'origin/main' })

      const check = { name: 'test', command: 'exit 1' }
      const outcome = yield* proved([main, host.revision], [{ ...check, readsTarget: true }])

      yield* proved(['0'.repeat(40), main, train], [check])
      yield* proved([main], [check])

      expect(asked).toEqual([{ targetHead: main, sameTree: [host.revision] }, { sameTree: [train] }, {}])
      // Known at both trees, so nothing ran.
      expect(outcome).toMatchObject({
        status: 'completed',
        evidence: { head: { tree: host.tree, checks: [] }, baseline: { checks: [] } }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('records one EvidenceRef per check at the revision’s tree, and the default branch as the baseline', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const asked: string[][] = []

      const outcome = yield* verificationExecutor({
        rootDir,
        known: (_work, trees) => Effect.sync(() => void asked.push([...trees])).pipe(Effect.as([]))
      })(work(host.origin, host.revision))

      expect(asked).toEqual([[host.tree, host.baselineTree]])
      expect(outcome.status).toBe('completed')
      expect(outcome.evidence?.head).toMatchObject({
        revision: host.revision,
        tree: host.tree,
        checks: [
          {
            name: 'test',
            command: 'test -f feature.txt && echo ok',
            status: 'passed',
            exitCode: 0,
            outputTail: 'ok\n'
          },
          { name: 'lint', status: 'failed', exitCode: 3, outputTail: '[REDACTED:credential]\n' },
          { name: 'version', status: 'passed', outputTail: '1\n' }
        ]
      })
      expect(outcome.evidence?.baseline).toMatchObject({
        tree: host.baselineTree,
        checks: [
          { name: 'test', status: 'failed' },
          { name: 'lint', status: 'failed' },
          { name: 'version', status: 'passed' }
        ]
      })
      expect(outcome.evidence?.head.checks.every(check => check.durationMs >= 0)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  /** A workspace member gives Bun a lockfile that `--frozen-lockfile` accepts, with nothing to download. */
  const bunProject = (preinstall: string) => ({
    'package.json': `{"name":"demo","workspaces":["pkg"],"scripts":{"preinstall":"${preinstall}"}}`,
    'pkg/package.json': '{"name":"pkg"}',
    'bun.lock': `{"lockfileVersion":2,"configVersion":1,"workspaces":{"":{"name":"demo"},"pkg":{"name":"pkg"}},"packages":{"pkg":["pkg@workspace:pkg"]}}`
  })

  const withManifest = (files: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* forge
      const clone = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-manifest-' })
      const git = (...args: string[]) => runCommand('git', ['-C', clone, ...args])

      yield* runCommand('git', ['clone', host.origin, clone])

      for (const branch of ['main', 'feature']) {
        yield* git('checkout', branch)

        yield* fs.makeDirectory(`${clone}/pkg`, { recursive: true })
        yield* fs.makeDirectory(`${clone}/.kitman`, { recursive: true })

        for (const [name, content] of Object.entries(files)) {
          yield* fs.makeDirectory(path.dirname(`${clone}/${name}`), { recursive: true })
          yield* fs.writeFileString(`${clone}/${name}`, content)
        }

        yield* git('add', '--all')
        yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', 'manifest')
        yield* git('push', 'origin', branch)
      }

      return {
        origin: host.origin,
        revision: (yield* git('rev-parse', 'feature')).trim(),
        tree: (yield* git('rev-parse', 'feature^{tree}')).trim(),
        baselineTree: (yield* git('rev-parse', 'main^{tree}')).trim()
      }
    })

  it.effect('installs both checkouts from their lockfiles before a benchmark prepares', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* withManifest(bunProject('touch installed'))
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, host.revision),
        checks: [],
        measure: {
          base: 'origin/main',
          plan: {
            command: "test -f installed && echo '{}'",
            prepare: 'test -f installed',
            metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }]
          },
          samples: 1,
          calibrate: false
        }
      })

      expect(outcome.failureSummary).toBeUndefined()
      expect(outcome.evidence?.measurement?.head).toHaveLength(1)
      expect(outcome.evidence?.measurement?.base).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('installs each checkout from its lockfiles before its checks run', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* withManifest({
        ...bunProject('touch installed')
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, host.revision),
        checks: [{ name: 'installed', command: 'test -f installed' }]
      })

      expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'installed', status: 'passed' }])
      expect(outcome.evidence?.baseline?.checks).toMatchObject([{ name: 'installed', status: 'passed' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("starts later checkouts from the default branch's own install, made once beside a branch's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      if (!(yield* probeCowSupport(`${rootDir}/bases`, `${rootDir}/runs`))) return
      const installs = `${rootDir}/installs`

      const host = yield* withManifest(
        bunProject(`(test -f feature.txt && echo branch || echo trunk) | tee -a ${installs} > installed-by`)
      )

      const check = { name: 'installed', command: 'cat installed-by' }

      const verify = verificationExecutor({
        rootDir,
        // The default branch's own checks are not due, so nothing else installs there.
        known: () => Effect.succeed([{ tree: host.baselineTree, ...check }])
      })

      const unit = { ...work(host.origin, host.revision), checks: [check] }
      const first = yield* verify(unit)

      expect(first.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'branch\n' }])
      expect(yield* fs.readFileString(installs)).toBe('branch\ntrunk\n')
      expect(yield* fs.exists(`${rootDir}/runs/${unit.runId}/${unit.id}-trunk`)).toBe(false)

      const second = yield* verify({ ...unit, id: 'verification-2' })

      expect(second.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'trunk\n' }])
      expect(yield* fs.readFileString(installs)).toBe('branch\ntrunk\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails a check that makes no progress as stalled, for its Runner to give the verification back', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const failure = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        checkHistory: makeCheckHistory({ floor: '1 second' })
      })({ ...work(host.origin, host.revision), checks: [{ name: 'hangs', command: 'sleep 60' }] }).pipe(Effect.flip)

      expect(failure).toBeInstanceOf(CheckStalled)
      expect(failure).toMatchObject({ check: 'hangs' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('watches a Verification while it runs, with a check under way only while a check process runs', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const checks = makeChecksUnderWay()
      const unit = work(host.origin, host.revision)
      const whileChecking: string[] = []
      const whileLookingUp: string[] = []

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.map(checks.state(unit.id), state => (whileLookingUp.push(state), [])),
        checksUnderWay: {
          ...checks,
          running: process =>
            checks.running(
              Effect.andThen(
                Effect.flatMap(checks.state(unit.id), state => Effect.sync(() => whileChecking.push(state))),
                process
              )
            )
        }
      })(unit)

      expect(outcome.evidence?.head.checks).toHaveLength(3)
      expect(whileChecking.length).toBeGreaterThanOrEqual(3)
      expect(new Set(whileChecking)).toEqual(new Set(['running']))
      expect(whileLookingUp.length).toBeGreaterThan(0)
      expect(new Set(whileLookingUp)).toEqual(new Set(['idle']))
      expect(yield* checks.state(unit.id)).toBe('unwatched')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('installs again when the install left a dependency of a workspace dependency unlinked', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* withManifest(unlinkedWorkspace(unlinkOnce))
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, host.revision),
        checks: [resolvesKit]
      })

      expect(outcome.failureSummary).toBeUndefined()
      expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'resolves', status: 'passed' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reads a bun.lock with comments, and still installs again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* withManifest(
        unlinkedWorkspace(unlinkOnce, '// Bun reads comments here. /* So does the probe, */ "and a // in a string": 1,')
      )

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, host.revision),
        checks: [resolvesKit]
      })

      expect(outcome.failureSummary).toBeUndefined()
      expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'resolves', status: 'passed' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails the verification, naming the dependency, when installing again leaves it unresolved', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* withManifest(unlinkedWorkspace(unlinkAlways))
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, host.revision),
        checks: [resolvesKit]
      })

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toContain('utils cannot resolve kit')
      expect(outcome.evidence).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('when the repository declares its checks need a Postgres', () => {
    const declared = postgresFor(['db', 'again'])

    /** Stands in for docker: each start is one Postgres, stopped with its scope. */
    const fakePostgres = (refuses?: string) => {
      const started: string[] = []
      const stopped: string[] = []

      const postgres: StartCheckPostgres = id =>
        id === refuses
          ? Effect.fail(new CheckPostgresUnavailable({ reason: 'docker is not running' }))
          : Effect.acquireRelease(
              Effect.sync(() => {
                started.push(id)

                return { container: `pg-${id}`, hostPort: 15_432 + started.length, user: 'kitman', password: 'pw' }
              }),
              () => Effect.sync(() => void stopped.push(id))
            )

      return { postgres, started, stopped }
    }

    const urlCheck = { name: 'db', command: 'printf %s "$POSTGRES_URL"' }

    it.live('gives the checks of each checkout a fresh one of their own, stopped once they have run', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* withManifest(declared)
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const fake = fakePostgres()

        const outcome = yield* verificationExecutor({
          rootDir,
          resolveChecks: givenChecks,
          known: () => Effect.succeed([]),
          postgres: fake.postgres
        })({
          ...work(host.origin, host.revision),
          checks: [urlCheck, { name: 'again', command: 'printf %s "$POSTGRES_URL"' }]
        })

        expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual([
          'postgres://kitman:pw@127.0.0.1:15433/kitman',
          'postgres://kitman:pw@127.0.0.1:15433/kitman'
        ])
        expect(outcome.evidence?.baseline?.checks.map(check => check.outputTail)).toEqual([
          'postgres://kitman:pw@127.0.0.1:15434/kitman',
          'postgres://kitman:pw@127.0.0.1:15434/kitman'
        ])
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline'])
        expect(fake.stopped).toEqual(fake.started)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('starts none for a repository that declares nothing', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const fake = fakePostgres()

        const outcome = yield* verificationExecutor({
          rootDir,
          resolveChecks: givenChecks,
          known: () => Effect.succeed([]),
          postgres: fake.postgres
        })({
          ...work(host.origin, host.revision),
          checks: [urlCheck]
        })

        expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual([''])
        expect(fake.started).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('runs a failed check of a repository that declares nothing only once', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const runs = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-runs-' })}/runs`
        const fake = fakePostgres()

        const outcome = yield* verificationExecutor({
          rootDir,
          resolveChecks: givenChecks,
          known: () => Effect.succeed([]),
          postgres: fake.postgres
        })({
          ...work(host.origin, host.revision),
          checks: [{ name: 'feature', command: `echo ran >> '${runs}'; ! test -f feature.txt` }]
        })

        expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'feature', status: 'failed' }])
        expect(outcome.evidence?.baseline?.checks).toMatchObject([{ name: 'feature', status: 'passed' }])
        expect(outcome.evidence?.head.checks[0]?.tests?.environmentFailure).toBeUndefined()
        expect((yield* fs.readFileString(runs)).split('\n').filter(Boolean)).toHaveLength(2)
        expect(fake.started).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('fails the verification, rather than skipping the tests, when the Runner cannot start one', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* withManifest(declared)
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          resolveChecks: givenChecks
        })({
          ...work(host.origin, host.revision),
          checks: [urlCheck]
        })

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary: 'kitman.config.ts gives checks a Postgres, and this Runner cannot start one.',
          failureClass: 'ServicesUnavailable'
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('fails the verification on a declaration it cannot read', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        const host = yield* withManifest({
          'kitman.config.ts': repositoryConfig("{ sandbox: { services: [{ kind: 'redis', checks: ['db'] }] } }")
        })

        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const fake = fakePostgres()

        const outcome = yield* verificationExecutor({
          rootDir,
          resolveChecks: givenChecks,
          known: () => Effect.succeed([]),
          postgres: fake.postgres
        })({
          ...work(host.origin, host.revision),
          checks: [urlCheck]
        })

        expect(outcome.status).toBe('failed')
        expect(outcome.failureSummary).toContain('kitman.config.ts does not evaluate to a Repository Profile')
        expect(fake.started).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    const onServices = postgresFor(['db', 'db2'])
    const head = 15_433
    const atBaseline = 15_434
    const firstRerun = 15_435

    /** Fails, as bun test names a failed test, on the Postgres published at each of `ports`; else prints its URL. */
    const failingOn = (ports: readonly number[], name = 'db') => ({
      name,
      command: `case "$POSTGRES_URL" in ${ports.map(port => `*:${port}/*`).join('|') || 'none'}) echo '(fail) db > writes'; exit 1;; esac; printf %s "$POSTGRES_URL"`
    })

    type Outcome = 'passed' | 'failed' | 'skipped'

    /** On the Postgres published at each port, leaves a JUnit report of these tests and fails when one failed. */
    const reportingOn = (
      byPort: Readonly<Record<number, Readonly<Record<string, Outcome>>>>,
      report: (tests: Readonly<Record<string, Outcome>>) => string = junitOf
    ) => ({
      name: 'db',
      command: `case "$POSTGRES_URL" in ${Object.entries(byPort)
        .map(
          ([port, tests]) =>
            `*:${port}/*) printf '%s' '${report(tests)}' > "$KITMAN_RUN_FILES_DIR/junit.xml"; exit ${Object.values(tests).includes('failed') ? 1 : 0};;`
        )
        .join(' ')} esac`
    })

    const verifyWith = (
      check: { readonly name: string; readonly command: string },
      options: {
        readonly checks?: readonly { readonly name: string; readonly command: string }[]
        readonly manifest?: Readonly<Record<string, string>>
        readonly refuses?: string
        readonly known?: (trees: { readonly tree: string; readonly baselineTree: string }) => readonly KnownEvidence[]
      } = {}
    ) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* withManifest(options.manifest ?? onServices)
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const fake = fakePostgres(options.refuses)

        const outcome = yield* verificationExecutor({
          rootDir,
          resolveChecks: givenChecks,
          known: () => Effect.succeed(options.known?.(host) ?? []),
          postgres: fake.postgres
        })({ ...work(host.origin, host.revision), checks: [...(options.checks ?? [check])] })

        return { outcome, fake }
      })

    it.live(
      'runs a check that failed at the head once more, in a clean checkout on a fresh one, and records the first failure as its environment’s when it passes',
      () =>
        Effect.gen(function* () {
          const { outcome, fake } = yield* verifyWith({
            name: 'db',
            command: `test -f made && echo dirty; touch made; case "$POSTGRES_URL" in *:${head}/*) echo '(fail) db > writes'; exit 1;; esac; echo ok`
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            {
              name: 'db',
              status: 'passed',
              exitCode: 0,
              outputTail: 'ok\n',
              tests: {
                environmentFailure: { exitCode: 1, failedTests: ['db > writes'], outputTail: '(fail) db > writes\n' },
                environmentJudged: true
              }
            }
          ])
          expect(outcome.evidence?.baseline?.checks).toMatchObject([{ name: 'db', status: 'passed' }])
          expect(fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
          expect(fake.stopped).toEqual(fake.started)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('reports a check that fails again on the fresh one as it first failed', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(failingOn([head, firstRerun]))
        const [check] = outcome.evidence?.head.checks ?? []

        expect(check).toMatchObject({
          status: 'failed',
          exitCode: 1,
          outputTail: '(fail) db > writes\n',
          tests: { failedTests: ['db > writes'], environmentJudged: true }
        })
        expect(check?.tests?.environmentFailure).toBeUndefined()
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('runs no check again that fails at the baseline too', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(failingOn([head, atBaseline]))

        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'failed' }])
        expect(outcome.evidence?.head.checks[0]?.tests).not.toHaveProperty('environmentJudged')
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('runs only the files of failed tests at the baseline, though the whole check is stored there', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const baselineRuns = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-runs-' })}/runs`
        const reads = 'pkg/reads.test.ts'
        const id = `${reads} > reads`
        const report = '"$KITMAN_RUN_FILES_DIR/junit.xml"'
        const passing = `<testcase classname="${reads}" name="reads"></testcase>`
        const failing = `<testcase classname="${reads}" name="reads"><failure/></testcase>`

        const check = {
          name: 'db',
          command: [
            `if test -f feature.txt; then printf '%s' '${failing}' > ${report}; exit 1; fi`,
            `printf '%s' '${passing}' > ${report}; git diff --name-only "$KITMAN_BASE_REVISION" HEAD >> '${baselineRuns}'`
          ].join('\n'),
          fullCommand: `printf '%s' '${passing}' > ${report}; echo whole >> '${baselineRuns}'`
        }

        const manifest = { ...onServices, [reads]: 'reads', 'pkg/other.test.ts': 'other' }
        const unstored = yield* verifyWith(check, { manifest })

        const stored = yield* verifyWith(check, {
          manifest,
          known: ({ baselineTree }) => [
            {
              tree: baselineTree,
              name: check.name,
              command: check.fullCommand,
              passed: true,
              skippedTests: [],
              ranDigests: [testDigest(id)]
            }
          ]
        })

        for (const { outcome, fake } of [unstored, stored]) {
          expect(outcome.failureSummary).toBeUndefined()
          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'failed', tests: { failedTests: [id], environmentJudged: true } }
          ])
          expect(fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
        }

        expect((yield* fs.readFileString(baselineRuns)).trim().split('\n')).toEqual([reads, reads])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    describe('for a failed check that runs only what the change affects', () => {
      const reads = 'pkg/reads.test.ts'
      const writes = 'pkg/writes.test.ts'
      const manifest = { ...onServices, [reads]: 'reads', [writes]: 'writes' }

      type Outcomes = Readonly<Record<string, Outcome>>

      /** Leaves a report of `tests`, by `file > name`, and exits as a runner does. */
      const reporting = (tests: Outcomes) => {
        const cases = Object.entries(tests).map(([id, outcome]) => {
          const [file, name] = id.split(' > ')

          return `<testcase classname="${file}" name="${name}">${{ passed: '', skipped: '<skipped/>', failed: '<failure/>' }[outcome]}</testcase>`
        })

        return `printf '%s' '${cases.join('')}' > "$KITMAN_RUN_FILES_DIR/junit.xml"; exit ${Object.values(tests).includes('failed') ? 1 : 0}`
      }

      /** Prints, at the baseline, the files it was asked of, or `whole` when the whole check runs there. */
      const affected = (runs: {
        readonly head: Outcomes
        readonly rerun?: Outcomes
        readonly files?: Outcomes
        readonly whole?: Outcomes
      }) => ({
        name: 'db',
        command: [
          `if test -f feature.txt; then case "$POSTGRES_URL" in *:${head}/*) ${reporting(runs.head)};; esac; ${reporting(runs.rerun ?? runs.head)}; fi`,
          'git diff --name-only "$KITMAN_BASE_REVISION" HEAD',
          runs.files === undefined ? 'exit 0' : reporting(runs.files)
        ].join('\n'),
        fullCommand: `echo whole; ${reporting(runs.whole ?? {})}`
      })

      it.live('marks a failure the baseline shares, and runs it on no fresh one', () =>
        Effect.gen(function* () {
          const { outcome, fake } = yield* verifyWith(
            affected({ head: { [`${reads} > a`]: 'failed' }, files: { [`${reads} > a`]: 'failed' } }),
            { manifest }
          )

          expect(outcome.evidence?.baseline?.checks).toMatchObject([{ status: 'failed', outputTail: `${reads}\n` }])
          expect(outcome.evidence?.head.checks).toMatchObject([
            {
              status: 'failed',
              tests: { failuresSince: { baselineTree: outcome.evidence?.baseline?.tree, shared: true } }
            }
          ])
          expect(fake.started).toEqual(['verification-1', 'verification-1-baseline'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('shares no failure with the baseline when only some of its tests fail there', () =>
        Effect.gen(function* () {
          const { outcome } = yield* verifyWith(
            affected({
              head: { [`${reads} > a`]: 'failed', [`${writes} > b`]: 'failed' },
              files: { [`${reads} > a`]: 'failed', [`${writes} > b`]: 'passed' }
            }),
            { manifest }
          )

          expect(outcome.evidence?.baseline?.checks).toMatchObject([{ outputTail: `${reads}\n${writes}\n` }])
          expect(outcome.evidence?.head.checks).toMatchObject([{ tests: { failuresSince: { shared: false } } }])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('runs one whose tests pass at the baseline again on a fresh one', () =>
        Effect.gen(function* () {
          const { outcome, fake } = yield* verifyWith(
            affected({
              head: { [`${reads} > a`]: 'failed' },
              rerun: { [`${reads} > a`]: 'passed' },
              files: { [`${reads} > a`]: 'passed' }
            }),
            { manifest }
          )

          expect(outcome.evidence?.baseline?.checks).toMatchObject([{ outputTail: `${reads}\n` }])
          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'passed', tests: { environmentFailure: { failedTests: [`${reads} > a`] } } }
          ])
          expect(fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('judges a test new at the head without the whole check at the baseline', () =>
        Effect.gen(function* () {
          const inNewFile = yield* verifyWith(affected({ head: { 'feature.txt > fresh': 'failed' } }), { manifest })

          expect(inNewFile.outcome.evidence?.baseline?.checks).toEqual([])
          expect(inNewFile.outcome.evidence?.head.checks).toMatchObject([
            { status: 'failed', tests: { failuresSince: { shared: false } } }
          ])
          expect(inNewFile.fake.started).toEqual(['verification-1'])

          const inOldFile = yield* verifyWith(
            affected({ head: { [`${reads} > fresh`]: 'failed' }, files: { [`${reads} > a`]: 'passed' } }),
            { manifest }
          )

          expect(inOldFile.outcome.evidence?.baseline?.checks).toMatchObject([{ outputTail: `${reads}\n` }])
          expect(inOldFile.outcome.evidence?.head.checks).toMatchObject([
            { status: 'failed', tests: { failuresSince: { shared: false } } }
          ])
          expect(inOldFile.fake.started).toEqual(['verification-1', 'verification-1-baseline'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('has the whole check run at the baseline when its failure cannot be tied to files that tell of it', () =>
        Effect.gen(function* () {
          const failsOn = (tests: Outcomes) => affected({ head: tests })

          const untied = [
            // Names no test, with a report and without one.
            { ...failsOn({}), command: `${reporting({ [`${reads} > a`]: 'passed' }).replace('exit 0', 'exit 1')}` },
            { ...failsOn({}), command: 'exit 1' },
            // Names a test with no file, alone and beside one with a file.
            failsOn({ 'db > a': 'failed' }),
            failsOn({ 'db > a': 'failed', [`${reads} > a`]: 'failed' }),
            // Those files report nothing at the baseline.
            failsOn({ [`${reads} > a`]: 'failed' })
          ]

          for (const check of untied) {
            const { outcome } = yield* verifyWith(check, { manifest })

            expect(outcome.evidence?.baseline?.checks).toMatchObject([
              { command: check.fullCommand, outputTail: 'whole\n' }
            ])
            expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'failed' }])
            expect(outcome.evidence?.head.checks[0]?.tests).not.toHaveProperty('failuresSince')
          }
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('compares a test only its run again fails with the whole check at the baseline', () =>
        Effect.gen(function* () {
          const check = affected({
            head: { [`${reads} > a`]: 'failed' },
            rerun: { [`${reads} > a`]: 'passed', [`${writes} > b`]: 'failed' },
            files: { [`${reads} > a`]: 'passed' }
          })

          const { outcome } = yield* verifyWith(check, { manifest })

          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'failed', tests: { failedTests: [`${writes} > b`] } }
          ])
          expect(outcome.evidence?.head.checks[0]?.tests).not.toHaveProperty('failuresSince')
          expect(outcome.evidence?.baseline?.checks).toMatchObject([{ command: check.fullCommand }])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('excuses no test a run again newly fails with what Kitman holds of the failure', () =>
        Effect.gen(function* () {
          const check = affected({ head: { [`${reads} > a`]: 'failed', [`${writes} > b`]: 'failed' } })

          const { outcome } = yield* verifyWith(check, {
            manifest,
            known: ({ tree, baselineTree }) => [
              {
                tree,
                name: check.name,
                command: check.command,
                evidence: {
                  name: check.name,
                  command: check.command,
                  status: 'failed',
                  exitCode: 1,
                  durationMs: 1,
                  outputTail: 'held',
                  tests: {
                    ...checkTests([
                      `<testcase classname="${reads}" name="a"><failure/></testcase><testcase classname="${writes}" name="b"><skipped/></testcase>`
                    ]),
                    skipsSince: { baselineTree, skippedSinceBaseline: [`${writes} > b`], newNotRun: [] },
                    failuresSince: { baselineTree, shared: true }
                  }
                }
              }
            ]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'failed', tests: { failedTests: [`${reads} > a`, `${writes} > b`] } }
          ])
          expect(outcome.evidence?.head.checks[0]?.tests).not.toHaveProperty('failuresSince')
          expect(outcome.evidence?.baseline?.checks).toMatchObject([{ command: check.fullCommand }])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('asks a baseline of a failure Kitman holds once, and another one of its files', () =>
        Effect.gen(function* () {
          const check = affected({
            head: { [`${reads} > a`]: 'failed' },
            files: { [`${reads} > a`]: 'failed' }
          })

          const heldAgainst = (baselineTreeOf: (host: { readonly baselineTree: string }) => string) =>
            verifyWith(check, {
              manifest,
              known: host => [
                {
                  tree: host.tree,
                  name: check.name,
                  command: check.command,
                  evidence: {
                    name: check.name,
                    command: check.command,
                    status: 'failed',
                    exitCode: 1,
                    durationMs: 1,
                    outputTail: 'held',
                    tests: {
                      ...checkTests([`<testcase classname="${reads}" name="a"><failure/></testcase>`]),
                      failuresSince: { baselineTree: baselineTreeOf(host), shared: false }
                    }
                  }
                }
              ]
            })

          const same = yield* heldAgainst(host => host.baselineTree)
          expect(same.outcome.evidence).toMatchObject({ head: { checks: [] }, baseline: { checks: [] } })

          const moved = yield* heldAgainst(() => 'an older baseline')
          expect(moved.outcome.evidence?.baseline?.checks).toMatchObject([{ outputTail: `${reads}\n` }])
          expect(moved.outcome.evidence?.head.checks).toMatchObject([
            {
              rechecked: true,
              outputTail: 'held',
              tests: { failuresSince: { baselineTree: moved.outcome.evidence?.baseline?.tree, shared: true } }
            }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )
    })

    it.live('gives no Postgres to a check the declaration does not name', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(failingOn([head], 'typecheck'), {
          checks: [failingOn([head], 'typecheck'), failingOn([], 'db')]
        })

        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'typecheck', status: 'passed', outputTail: '' },
          { name: 'db', status: 'passed', outputTail: 'postgres://kitman:pw@127.0.0.1:15433/kitman' }
        ])
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('gives each check it runs again a fresh one of its own', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(failingOn([head]), {
          checks: [failingOn([head], 'db'), failingOn([head], 'db2')]
        })

        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'db', status: 'passed', outputTail: 'postgres://kitman:pw@127.0.0.1:15435/kitman' },
          { name: 'db2', status: 'passed', outputTail: 'postgres://kitman:pw@127.0.0.1:15436/kitman' }
        ])
        expect(fake.started).toEqual([
          'verification-1',
          'verification-1-baseline',
          'verification-1-rerun-1',
          'verification-1-rerun-2'
        ])
        expect(fake.stopped).toEqual(fake.started)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('fails the verification on its Runner host, charging no test, when the fresh one will not start', () =>
      Effect.gen(function* () {
        const { outcome } = yield* verifyWith(failingOn([head]), { refuses: 'verification-1-rerun-1' })

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary: 'The checks need a Postgres, which this Runner could not start: docker is not running',
          failureClass: 'ServicesUnavailable',
          hostCause: 'docker'
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('charges the failed tests the run again did not show passing, and not those it did', () =>
      Effect.gen(function* () {
        const { outcome } = yield* verifyWith(
          reportingOn({
            [head]: { a: 'failed', b: 'failed' },
            [atBaseline]: { a: 'passed', b: 'passed' },
            [firstRerun]: { a: 'passed', b: 'skipped' }
          })
        )

        expect(outcome.evidence?.head.checks).toMatchObject([
          {
            status: 'failed',
            tests: { failedTests: ['db > b'], environmentFailure: { exitCode: 1, failedTests: ['db > a'] } }
          }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('passes a check whose run again fails only tests that passed on its first run', () =>
      Effect.gen(function* () {
        const { outcome } = yield* verifyWith(
          reportingOn({
            [head]: { a: 'failed', c: 'passed' },
            [atBaseline]: { a: 'passed', c: 'passed' },
            [firstRerun]: { a: 'passed', c: 'failed' }
          })
        )

        expect(outcome.evidence?.head.checks).toMatchObject([
          { status: 'passed', tests: { environmentFailure: { failedTests: ['db > a'], retryFailedTests: ['db > c'] } } }
        ])
        expect(outcome.evidence?.head.checks[0]?.tests?.failedTests).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('charges a test that failed on the run again and never ran on the first', () =>
      Effect.gen(function* () {
        const { outcome } = yield* verifyWith(
          reportingOn({
            [head]: { a: 'failed' },
            [atBaseline]: { a: 'passed' },
            [firstRerun]: { a: 'passed', c: 'failed' }
          })
        )

        expect(outcome.evidence?.head.checks).toMatchObject([
          { status: 'failed', tests: { failedTests: ['db > c'], environmentFailure: { failedTests: ['db > a'] } } }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('runs a failure again whose tests pass at the baseline, though another fails there', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(
          reportingOn({
            [head]: { a: 'failed', b: 'passed' },
            [atBaseline]: { a: 'passed', b: 'failed' },
            [firstRerun]: { a: 'passed', b: 'passed' }
          })
        )

        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed' }])
        expect(fake.started).toContain('verification-1-rerun-1')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('runs no failure again whose test the baseline skipped, though the baseline passed', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(
          reportingOn({ [head]: { a: 'failed' }, [atBaseline]: { a: 'skipped' } })
        )

        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'failed' }])
        expect(outcome.evidence?.head.checks[0]?.tests).not.toHaveProperty('environmentJudged')
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'runs a check again whose suite setup timed out, though another failure fails at the baseline too, and judges only that suite',
      () =>
        Effect.gen(function* () {
          const { outcome, fake } = yield* verifyWith(
            reportingOn(
              {
                [head]: { marketplace: 'failed', 'marketplace > adds': 'skipped', flaky: 'failed', fresh: 'failed' },
                [atBaseline]: { 'marketplace > adds': 'passed', flaky: 'failed' },
                [firstRerun]: { 'marketplace > adds': 'passed', flaky: 'failed', fresh: 'passed' }
              },
              vitestJunitOf
            )
          )

          expect(outcome.evidence?.head.checks).toMatchObject([
            {
              status: 'failed',
              tests: {
                skippedTests: [],
                failedTests: ['db > flaky', 'db > fresh'],
                environmentFailure: { failedTests: ['db > marketplace'] }
              }
            }
          ])
          expect(fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'runs a check again whose suite setup timed out, though the suite skips a test of its own, and when the baseline lacks it',
      () =>
        Effect.gen(function* () {
          const skipsOne = yield* verifyWith(
            reportingOn(
              {
                [head]: { marketplace: 'failed', 'marketplace > adds': 'skipped', 'marketplace > later': 'skipped' },
                [atBaseline]: { 'marketplace > adds': 'passed', 'marketplace > later': 'skipped' },
                [firstRerun]: { 'marketplace > adds': 'passed', 'marketplace > later': 'skipped' }
              },
              vitestJunitOf
            )
          )

          expect(skipsOne.outcome.evidence?.head.checks).toMatchObject([
            {
              status: 'passed',
              tests: {
                skippedTests: ['db > marketplace > later'],
                environmentFailure: { failedTests: ['db > marketplace'] }
              }
            }
          ])
          expect(skipsOne.fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])

          const newSuite = yield* verifyWith(
            reportingOn(
              {
                [head]: { marketplace: 'failed', 'marketplace > adds': 'skipped', other: 'passed' },
                [atBaseline]: { other: 'passed' },
                [firstRerun]: { 'marketplace > adds': 'passed', other: 'passed' }
              },
              vitestJunitOf
            )
          )

          expect(newSuite.outcome.evidence?.head.checks).toMatchObject([{ status: 'passed' }])
          expect(newSuite.fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('runs no check again for a skip it shares with the baseline, or for a new skipped test', () =>
      Effect.gen(function* () {
        const sharedSetupFailure = yield* verifyWith(
          reportingOn(
            {
              [head]: { marketplace: 'failed', 'marketplace > adds': 'skipped' },
              [atBaseline]: { marketplace: 'failed', 'marketplace > adds': 'skipped' }
            },
            vitestJunitOf
          )
        )

        expect(sharedSetupFailure.fake.started).toEqual(['verification-1', 'verification-1-baseline'])

        const sharedSkip = yield* verifyWith(
          reportingOn({ [head]: { a: 'passed', b: 'skipped' }, [atBaseline]: { a: 'passed', b: 'skipped' } })
        )

        expect(sharedSkip.fake.started).toEqual(['verification-1', 'verification-1-baseline'])

        const newSkip = yield* verifyWith(
          reportingOn({ [head]: { a: 'passed', b: 'skipped' }, [atBaseline]: { a: 'passed' } })
        )

        expect(newSkip.outcome.evidence?.head.checks).toMatchObject([
          { status: 'passed', tests: { skippedTests: ['db > b'] } }
        ])
        expect(newSkip.outcome.evidence?.head.checks[0]?.tests?.skippedRerun).toBeUndefined()
        expect(newSkip.fake.started).toEqual(['verification-1', 'verification-1-baseline'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('runs a check again when the head skips contract tests the baseline ran', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(
          reportingOn(
            {
              [head]: {
                'my-teams > reads': 'skipped',
                'runner-eligibility > claims': 'skipped',
                'other > passes': 'passed'
              },
              [atBaseline]: {
                'my-teams > reads': 'passed',
                'runner-eligibility > claims': 'passed',
                'other > passes': 'passed'
              },
              [firstRerun]: {
                'my-teams > reads': 'passed',
                'runner-eligibility > claims': 'passed',
                'other > passes': 'passed'
              }
            },
            vitestJunitOf
          )
        )

        const [check] = outcome.evidence?.head.checks ?? []
        const [baseline] = outcome.evidence?.baseline?.checks ?? []

        expect(check?.status).toBe('passed')
        expect(check?.tests?.skippedTests).toEqual([])
        expect(testsNotRun(check?.tests, baseline?.tests)).toEqual({
          skippedSinceBaseline: [],
          newNotRun: []
        })
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
        expect(fake.stopped).toEqual(fake.started)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('records skippedRerun when rerunning skipped baseline tests still skips or fails them', () =>
      Effect.gen(function* () {
        const stillSkipped = yield* verifyWith(
          reportingOn(
            {
              [head]: { 'my-teams > reads': 'skipped', 'other > passes': 'passed' },
              [atBaseline]: { 'my-teams > reads': 'passed', 'other > passes': 'passed' },
              [firstRerun]: { 'my-teams > reads': 'skipped', 'other > passes': 'passed' }
            },
            vitestJunitOf
          )
        )

        const [skippedCheck] = stillSkipped.outcome.evidence?.head.checks ?? []

        expect(skippedCheck?.status).toBe('passed')
        expect(skippedCheck?.tests?.skippedTests).toEqual(['db > my-teams > reads'])
        expect(skippedCheck?.tests?.skippedRerun).toEqual({ skippedTests: ['db > my-teams > reads'] })
        expect(skippedCheck?.tests?.environmentFailure).toBeUndefined()
        expect(stillSkipped.fake.started).toEqual([
          'verification-1',
          'verification-1-baseline',
          'verification-1-rerun-1'
        ])

        const rerunFailed = yield* verifyWith(
          reportingOn(
            {
              [head]: { 'my-teams > reads': 'skipped', 'other > passes': 'passed' },
              [atBaseline]: { 'my-teams > reads': 'passed', 'other > passes': 'passed' },
              [firstRerun]: { 'my-teams > reads': 'failed', 'other > passes': 'passed' }
            },
            vitestJunitOf
          )
        )

        const [failedCheck] = rerunFailed.outcome.evidence?.head.checks ?? []

        expect(failedCheck?.status).toBe('failed')
        expect(failedCheck?.tests?.skippedTests).toEqual([])
        expect(failedCheck?.tests?.failedTests).toEqual(['db > my-teams > reads'])
        expect(failedCheck?.tests?.skippedRerun).toEqual({ failedTests: ['db > my-teams > reads'] })
        expect(failedCheck?.tests?.environmentJudged).toBe(true)
        expect(failedCheck?.tests?.environmentFailure).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('reruns only baseline-run skipped tests when the baseline is cached, not newly added skips', () =>
      Effect.gen(function* () {
        const droppedCheck = reportingOn(
          {
            [head]: { 'my-teams > reads': 'skipped', 'other > passes': 'passed' },
            // With the baseline cached, the rerun is the second Postgres started.
            [atBaseline]: { 'my-teams > reads': 'passed', 'other > passes': 'passed' }
          },
          vitestJunitOf
        )

        const { outcome, fake } = yield* verifyWith(droppedCheck, {
          known: ({ baselineTree }) => [
            {
              tree: baselineTree,
              name: droppedCheck.name,
              command: droppedCheck.command,
              skippedTests: [],
              ranDigests: [testDigest('db > my-teams > reads'), testDigest('db > other > passes')].sort()
            }
          ]
        })

        const [headCheck] = outcome.evidence?.head.checks ?? []

        expect(headCheck?.status).toBe('passed')
        expect(headCheck?.tests?.skippedTests).toEqual([])
        expect(headCheck?.tests?.skippedRerun).toBeUndefined()
        expect(fake.started).toEqual(['verification-1', 'verification-1-rerun-1'])

        const newSkipCheck = reportingOn(
          {
            [head]: { 'new-feature > todo': 'skipped', 'other > passes': 'passed' }
          },
          vitestJunitOf
        )

        const newSkip = yield* verifyWith(newSkipCheck, {
          known: ({ baselineTree }) => [
            {
              tree: baselineTree,
              name: newSkipCheck.name,
              command: newSkipCheck.command,
              skippedTests: [],
              ranDigests: [testDigest('db > other > passes')]
            }
          ]
        })

        const [newSkipHead] = newSkip.outcome.evidence?.head.checks ?? []

        expect(newSkipHead?.status).toBe('passed')
        expect(newSkipHead?.tests?.skippedTests).toEqual(['db > new-feature > todo'])
        expect(newSkipHead?.tests?.skippedRerun).toBeUndefined()
        expect(newSkip.fake.started).toEqual(['verification-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('reruns a pipeline check that skips tests its stored baseline ran', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const marker = `${rootDir}/ran-once`

        const pipeline = {
          name: 'platform-quality',
          command: `if [ -f ${marker} ]; then report='${vitestJunitOf({ reads: 'passed' })}'; else touch ${marker}; report='${vitestJunitOf({ reads: 'skipped' })}'; fi; printf '%s' "$report" > "$KITMAN_RUN_FILES_DIR/junit.xml"`,
          pipeline: true
        }

        const { evidence } = yield* verificationExecutor({
          rootDir,
          docker: fakeDaemon().docker,
          known: (_, [, baselineTree = '']) =>
            Effect.succeed([
              {
                tree: baselineTree,
                name: pipeline.name,
                command: pipeline.command,
                skippedTests: [],
                ranDigests: [testDigest('db > reads')]
              }
            ])
        })({ ...work(host.origin, host.revision), checks: [pipeline, { name: 'lint', command: 'true' }] })

        expect(evidence?.head.checks).toMatchObject([
          { status: 'passed', tests: { passed: 1, skippedTests: [] } },
          { name: 'lint', status: 'passed' }
        ])
        expect(evidence?.head.checks[0]?.tests?.skippedRerun).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    describe('with evidence Kitman already holds for the head', () => {
      type Tests = Readonly<Record<string, Outcome>>

      /** What Kitman holds of a run of `check` at `tree` that reported `tests`. */
      const heldAt = (
        tree: string,
        check: { readonly name: string; readonly command: string },
        tests: Tests,
        more: Partial<CheckTests> = {}
      ): KnownEvidence => {
        const failed = Object.values(tests).includes('failed')

        return {
          tree,
          ...check,
          evidence: {
            ...check,
            status: failed ? 'failed' : 'passed',
            exitCode: failed ? 1 : 0,
            durationMs: 10,
            outputTail: 'held',
            tests: { ...checkTests([vitestJunitOf(tests)]), ...more }
          }
        }
      }

      // Nothing runs at the head, so the baseline's Postgres is the first started and the rerun's the second.
      const baselineFirst = head
      const rerun = atBaseline

      const verifyHeld = (tests: Tests, onRerun: Tests, more: Partial<CheckTests> = {}) => {
        const check = reportingOn(
          { [baselineFirst]: { reads: 'passed', other: 'passed' }, [rerun]: onRerun },
          vitestJunitOf
        )

        return verifyWith(check, { known: ({ tree }) => [heldAt(tree, check, tests, more)] })
      }

      it.live('reruns the tests it skipped that the baseline now ran', () =>
        Effect.gen(function* () {
          const { outcome, fake } = yield* verifyHeld(
            { reads: 'skipped', other: 'passed' },
            { reads: 'passed', other: 'passed' }
          )

          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'passed', rechecked: true, tests: { passed: 2, skipped: 0, skippedTests: [] } }
          ])
          expect(outcome.evidence?.head.checks[0]?.tests?.skippedRerun).toBeUndefined()
          expect(fake.started).toEqual(['verification-1-baseline', 'verification-1-rerun-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('records what the rerun still skips or fails, and charges no test the held run passed', () =>
        Effect.gen(function* () {
          const skips = yield* verifyHeld({ reads: 'skipped', other: 'passed' }, { reads: 'skipped', other: 'failed' })

          expect(skips.outcome.evidence?.head.checks).toMatchObject([
            {
              status: 'passed',
              rechecked: true,
              tests: {
                skippedRerun: { skippedTests: ['db > reads'] },
                environmentFailure: { retryFailedTests: ['db > other'] }
              }
            }
          ])

          const fails = yield* verifyHeld({ reads: 'skipped', other: 'passed' }, { reads: 'failed', other: 'passed' })

          expect(fails.outcome.evidence?.head.checks).toMatchObject([
            {
              status: 'failed',
              rechecked: true,
              tests: { failedTests: ['db > reads'], skippedRerun: { failedTests: ['db > reads'] } }
            }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('keeps a held failure failed when the rerun passes', () =>
        Effect.gen(function* () {
          const { outcome } = yield* verifyHeld(
            { reads: 'skipped', other: 'failed' },
            { reads: 'passed', other: 'passed' }
          )

          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'failed', rechecked: true, tests: { failedTests: ['db > other'], skippedTests: [] } }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('reruns nothing for a skip an earlier rerun settled, or one the baseline did not run', () =>
        Effect.gen(function* () {
          const settled = yield* verifyHeld(
            { reads: 'skipped', other: 'passed' },
            {},
            {
              skippedRerun: { skippedTests: ['db > reads'] }
            }
          )

          expect(settled.outcome.evidence?.head.checks).toEqual([])
          expect(settled.fake.started).toEqual(['verification-1-baseline'])

          const fresh = yield* verifyHeld({ added: 'skipped', other: 'passed' }, {})

          expect(fresh.outcome.evidence?.head.checks).toEqual([])
          expect(fresh.fake.started).toEqual(['verification-1-baseline'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )
    })

    it.live(
      'keeps a passing head check passed when a skipped-only rerun fails without naming a failed test or cannot start its service',
      () =>
        Effect.gen(function* () {
          const crashedRerun = yield* verifyWith({
            name: 'db',
            command: `case "$POSTGRES_URL" in
            *:${head}/*) printf '%s' '${vitestJunitOf({ 'my-teams > reads': 'skipped', 'other > passes': 'passed' })}' > "$KITMAN_RUN_FILES_DIR/junit.xml"; echo ok;;
            *:${atBaseline}/*) printf '%s' '${vitestJunitOf({ 'my-teams > reads': 'passed', 'other > passes': 'passed' })}' > "$KITMAN_RUN_FILES_DIR/junit.xml"; echo ok;;
            *:${firstRerun}/*) echo 'unhandled crash before junit'; exit 1;;
          esac`
          })

          expect(crashedRerun.outcome.status).toBe('completed')

          const [crashedCheck] = crashedRerun.outcome.evidence?.head.checks ?? []

          expect(crashedCheck?.status).toBe('passed')
          expect(crashedCheck?.exitCode).toBe(0)
          expect(crashedCheck?.outputTail).toBe('ok\n')
          expect(crashedCheck?.tests?.skippedTests).toEqual(['db > my-teams > reads'])
          expect(crashedCheck?.tests?.skippedRerun).toEqual({ rerunFailed: true })
          expect(crashedCheck?.tests?.failedTests).toBeUndefined()

          const unavailableRerun = yield* verifyWith(
            reportingOn(
              {
                [head]: { 'my-teams > reads': 'skipped', 'other > passes': 'passed' },
                [atBaseline]: { 'my-teams > reads': 'passed', 'other > passes': 'passed' }
              },
              vitestJunitOf
            ),
            { refuses: 'verification-1-rerun-1' }
          )

          expect(unavailableRerun.outcome.status).toBe('completed')

          const [unavailableCheck] = unavailableRerun.outcome.evidence?.head.checks ?? []

          expect(unavailableCheck?.status).toBe('passed')
          expect(unavailableCheck?.tests?.skippedTests).toEqual(['db > my-teams > reads'])
          expect(unavailableCheck?.tests?.skippedRerun).toEqual({ rerunFailed: true })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'reruns a skipped test whose digest fell past the 100,000 digest cap on both cached and live baselines',
      () =>
        Effect.gen(function* () {
          // For `db > test 0`..`db > test 100000`, `db > test 20882` sorts past the first 100,000 digests.
          const truncatedCheck = reportingOn(
            {
              [head]: { 'test 20882': 'skipped', 'shared > skip': 'skipped', 'other > passes': 'passed' },
              [atBaseline]: { 'test 20882': 'passed', 'shared > skip': 'skipped', 'other > passes': 'passed' }
            },
            vitestJunitOf
          )

          const cachedDigests = Array.from({ length: 100_000 }, (_, index) => index.toString(16).padStart(16, '0'))

          const cached = yield* verifyWith(truncatedCheck, {
            known: ({ baselineTree }) => [
              {
                tree: baselineTree,
                name: truncatedCheck.name,
                command: truncatedCheck.command,
                skippedTests: ['db > shared > skip'],
                ranDigests: cachedDigests
              }
            ]
          })

          const [cachedHead] = cached.outcome.evidence?.head.checks ?? []

          expect(cachedHead?.status).toBe('passed')
          expect(cachedHead?.tests?.skippedTests).toEqual(['db > shared > skip'])
          expect(cachedHead?.tests?.skippedRerun).toBeUndefined()
          expect(cached.fake.started).toEqual(['verification-1', 'verification-1-rerun-1'])

          const liveScript = [
            'const fs = require("node:fs");',
            'const url = process.env.POSTGRES_URL || "";',
            'const out = process.env.KITMAN_RUN_FILES_DIR + "/junit.xml";',
            `if (url.includes(":${head}/")) {`,
            '  fs.writeFileSync(out, "<testsuite><testcase classname=\\"db\\" name=\\"test 20882\\"><skipped/></testcase><testcase classname=\\"db\\" name=\\"test 0\\"/></testsuite>");',
            '} else {',
            '  const parts = ["<testsuite>"];',
            '  for (let i = 0; i <= 100000; i++) parts.push(`<testcase classname="db" name="test ${i}"/>`);',
            '  parts.push("</testsuite>");',
            '  fs.writeFileSync(out, parts.join(""));',
            '}'
          ].join(' ')

          const live = yield* verifyWith({ name: 'db', command: `bun -e '${liveScript}'` })
          const [liveHead] = live.outcome.evidence?.head.checks ?? []

          expect(liveHead?.status).toBe('passed')
          expect(liveHead?.tests?.skippedTests).toEqual([])
          expect(liveHead?.tests?.skippedRerun).toBeUndefined()
          expect(liveHead?.tests?.ranDigests).toContain(testDigest('db > test 20882'))
          expect(live.fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      60_000
    )

    /** At each run in turn, leaves a JUnit report as vitest writes one of these tests, and fails when one failed. */
    const reportingInTurn = (runs: string, turns: readonly Readonly<Record<string, Outcome>>[]) => ({
      name: 'db',
      command: `echo ran >> '${runs}'; case $(grep -c '' '${runs}') in ${turns
        .map(
          (tests, index) =>
            `${index + 1}) printf '%s' '${vitestJunitOf(tests)}' > "$KITMAN_RUN_FILES_DIR/junit.xml"; exit ${Object.values(tests).includes('failed') ? 1 : 0};;`
        )
        .join(' ')} esac`
    })

    /** Verifies `turns` with no services and the baseline's evidence cached, and how many times the check ran. */
    const verifyInTurn = (turns: readonly Readonly<Record<string, Outcome>>[]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const runs = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-runs-' })}/runs`
        const check = reportingInTurn(runs, turns)

        const { outcome, fake } = yield* verifyWith(check, {
          manifest: { 'pkg/note.txt': 'no services' },
          known: ({ baselineTree }) => [{ tree: baselineTree, name: check.name, command: check.command }]
        })

        return { outcome, fake, runs: (yield* fs.readFileString(runs)).split('\n').filter(Boolean).length }
      })

    it.live(
      'runs a check again whose nested suite setup timed out, with the baseline cached and no services, and clears it when its tests pass',
      () =>
        Effect.gen(function* () {
          const { outcome, fake, runs } = yield* verifyInTurn([
            { inner: 'failed', 'outer > inner > adds': 'skipped', 'outer > keeps': 'passed' },
            { 'outer > inner > adds': 'passed', 'outer > keeps': 'passed' }
          ])

          expect(outcome.evidence?.head.checks).toMatchObject([
            {
              status: 'passed',
              tests: { skippedTests: [], environmentFailure: { exitCode: 1, failedTests: ['db > inner'] } }
            }
          ])
          expect(outcome.evidence?.baseline?.checks).toEqual([])
          expect(runs).toBe(2)
          expect(fake.started).toEqual([])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('runs a check again whose file setup timed out, and keeps the skip when it times out again', () =>
      Effect.gen(function* () {
        const timedOut = { db: 'failed', adds: 'skipped' } as const
        const { outcome, runs } = yield* verifyInTurn([timedOut, timedOut])

        expect(outcome.evidence?.head.checks).toMatchObject([
          { status: 'failed', tests: { skippedTests: ['db > adds'], failedTests: ['db'] } }
        ])
        expect(outcome.evidence?.head.checks[0]?.tests).not.toHaveProperty('environmentFailure')
        expect(runs).toBe(2)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('runs the baseline again when its evidence is cached, and reports that evidence no more', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(failingOn([head]), {
          known: ({ baselineTree }) => [{ tree: baselineTree, name: 'db', command: failingOn([head]).command }]
        })

        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed' }])
        expect(outcome.evidence?.baseline?.checks).toEqual([])
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('runs a cached head failure again that no fresh one judged, and reuses one that one did', () =>
      Effect.gen(function* () {
        const failure = (unjudgedFailure: boolean) => ({
          known: ({ tree }: { readonly tree: string }) => [
            { tree, name: 'db', command: failingOn([head]).command, unjudgedFailure }
          ]
        })

        const unjudged = yield* verifyWith(failingOn([head]), failure(true))
        expect(unjudged.outcome.evidence?.head.checks).toMatchObject([{ status: 'passed' }])
        expect(unjudged.fake.started).toContain('verification-1-rerun-1')

        const judged = yield* verifyWith(failingOn([head]), failure(false))
        expect(judged.outcome.evidence?.head.checks).toEqual([])
        expect(judged.fake.started).toEqual(['verification-1-baseline'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('in srt, lets a check reach only that Postgres’s port, through a tunnel on its own loopback', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* withManifest(declared)
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const config = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-config-' })
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
        const fake = fakePostgres()

        // Keeps srt's settings and the tunnel it was given, then runs the check alone: sh -c <tunnel> sh <check>.
        yield* fs.writeFileString(
          `${dir}/srt`,
          `cat "$2" > ${dir}/settings.json; shift 3; printf %s "$3" > ${dir}/tunnel.sh; exec sh -c "$5"\n`
        )

        const outcome = yield* verificationExecutor({
          rootDir,
          resolveChecks: givenChecks,
          known: () => Effect.succeed([]),
          postgres: fake.postgres,
          sandbox: {
            backend: 'srt',
            srtCommand: ['sh', `${dir}/srt`],
            apiUrl: 'https://kitman.test',
            runner: {
              workRoot: rootDir,
              bundleCache: config,
              kitmanConfigDir: config,
              authStore: path.join(config, 'auth.json')
            }
          }
        })({ ...work(host.origin, host.revision), checks: [urlCheck] })

        expect(outcome.evidence?.baseline?.checks.map(check => check.outputTail)).toEqual([
          'postgres://kitman:pw@127.0.0.1:5432/kitman'
        ])
        expect(yield* fs.readFileString(`${dir}/tunnel.sh`)).toContain('PROXY:${proxy%:*}:127.0.0.1:15434,')
        expect(yield* Effect.flatMap(fs.readFileString(`${dir}/settings.json`), decodeJsonString)).toMatchObject({
          network: { allowedDomains: expect.arrayContaining(['127.0.0.1:15434']) }
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    const fakeSrtSandbox = (srtCommand: readonly [string, ...string[]], rootDir: string, config: string) =>
      Effect.map(Path.Path, path => ({
        backend: 'srt' as const,
        srtCommand,
        apiUrl: 'https://kitman.test',
        runner: {
          workRoot: rootDir,
          bundleCache: config,
          kitmanConfigDir: config,
          authStore: path.join(config, 'auth.json')
        }
      }))

    it.live('fails the verification once, with the tunnel’s reason, when srt cannot reach that Postgres', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* withManifest(declared)
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const config = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-config-' })
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
        const fake = fakePostgres()

        // The tunnel answers as one whose proxy refused the CONNECT.
        yield* fs.writeFileString(
          `${dir}/srt`,
          'shift 3; echo "Kitman: the Postgres tunnel did not open: Postgres did not answer through it" >&2; exit 1\n'
        )

        const outcome = yield* verificationExecutor({
          rootDir,
          resolveChecks: givenChecks,
          known: () => Effect.succeed([]),
          postgres: fake.postgres,
          sandbox: yield* fakeSrtSandbox(['sh', `${dir}/srt`], rootDir, config)
        })({ ...work(host.origin, host.revision), checks: [urlCheck] })

        expect(outcome.status).toBe('failed')
        expect(outcome.failureSummary).toContain('could not reach the Postgres kitman.config.ts gives them')
        expect(outcome.failureSummary).toContain('Postgres did not answer through it')
        expect(outcome.evidence).toBeUndefined()
        expect(fake.stopped).toEqual(fake.started)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('in srt on macOS, lets a check reach that Postgres only by the Runner’s socket for it', ctx =>
      Effect.gen(function* () {
        if (!unixSocketsAllowed) return ctx.skip()
        const fs = yield* FileSystem.FileSystem
        const host = yield* withManifest(declared)
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const config = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-config-' })
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
        const fake = fakePostgres()

        // Keeps srt's settings, then runs the check as given: sh -c <check>.
        yield* fs.writeFileString(
          `${dir}/srt`,
          `cat "$2" > ${dir}/settings.json; shift 3; socket=$(printf %s "\${POSTGRES_URL##*host=}" | sed 's#%2F#/#g'); [ -S "$socket/.s.PGSQL.5432" ] || exit 9; exec "$@"\n`
        )

        const outcome = yield* verificationExecutor({
          rootDir,
          resolveChecks: givenChecks,
          known: () => Effect.succeed([]),
          postgres: fake.postgres,
          sandbox: { ...(yield* fakeSrtSandbox(['sh', `${dir}/srt`], rootDir, config)), platform: 'darwin' }
        })({ ...work(host.origin, host.revision), checks: [urlCheck] })

        const [check] = outcome.evidence?.baseline?.checks ?? []
        const socketDir = decodeURIComponent(check?.outputTail.split('host=')[1] ?? '')

        expect(check).toMatchObject({ status: 'passed' })
        expect(check?.outputTail).toBe(`postgres://kitman:pw@localhost/kitman?host=${encodeURIComponent(socketDir)}`)

        const settings = yield* Effect.flatMap(fs.readFileString(`${dir}/settings.json`), decodeJsonString)

        expect(settings).toMatchObject({ network: { allowUnixSockets: [socketDir] } })
        expect(yield* fs.readFileString(`${dir}/settings.json`)).not.toContain('127.0.0.1:')
        expect(yield* fs.exists(socketDir)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('in docker, puts that Postgres on each check’s network, where the check reaches it by name', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* withManifest(declared)
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const config = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-config-' })

        const runner = {
          workRoot: rootDir,
          bundleCache: config,
          kitmanConfigDir: config,
          authStore: path.join(config, 'auth.json')
        }

        const fake = fakePostgres()
        const joined: string[] = []
        const left: string[] = []
        const proxies: string[][] = []

        const containers: ContainerRunner = {
          cpuTime: () => Effect.undefined,
          createInternalNetwork: () => Effect.void,
          run: run => Effect.sync(() => void (run.name.startsWith('kitman-egress-') && proxies.push([...run.command]))),
          exec: exec => Effect.sync(() => ({ exitCode: 0, output: exec.env['POSTGRES_URL'] ?? '' })),
          connect: input =>
            Effect.sync(
              () => void (input.alias === 'kitman-postgres' && joined.push(`${input.container}@${input.network}`))
            ),
          disconnect: input => Effect.sync(() => void left.push(`${input.container}@${input.network}`)),
          removeLabelled: () => Effect.void
        }

        const outcome = yield* verificationExecutor({
          rootDir,
          resolveChecks: givenChecks,
          known: () => Effect.succeed([]),
          postgres: fake.postgres,
          sandbox: {
            backend: 'docker',
            docker: { containers, image: 'kitman/agent@sha256:abc' },
            runnerId: 'runner-1',
            apiUrl: 'https://kitman.test',
            runner
          }
        })({ ...work(host.origin, host.revision), checks: [urlCheck] })

        expect(outcome.evidence?.head.checks).toMatchObject([
          { status: 'passed', outputTail: 'postgres://kitman:pw@kitman-postgres:5432/kitman' }
        ])
        expect(joined).toEqual([
          'pg-verification-1@kitman-agent-net-verification-1',
          'pg-verification-1-baseline@kitman-agent-net-verification-1'
        ])
        expect(left).toEqual(joined)
        expect(proxies[0]?.at(-1)).not.toContain('127.0.0.1')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  /** Stands in for the host's docker: each start is one pipeline check's daemon, stopped with its scope. */
  const fakeDaemon = () => {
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

  describe('a check that runs only what the change affects', () => {
    const affecting = (command: string, fullCommand = 'echo whole') => ({ name: 'test', command, fullCommand })

    const verifying = (
      check: ReturnType<typeof affecting>,
      options: {
        readonly known?: (host: { readonly tree: string; readonly baselineTree: string }) => readonly KnownEvidence[]
        readonly revision?: string
      } = {}
    ) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

        const { evidence } = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed(options.known?.(host) ?? [])
        })({ ...work(host.origin, options.revision ?? host.revision), checks: [check] })

        return { evidence, base: (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim() }
      })

    it.effect('gets the baseline commit to compare with, and runs nothing at the baseline when it passes', () =>
      Effect.gen(function* () {
        const { evidence, base } = yield* verifying(
          affecting('git diff --name-only "$KITMAN_BASE_REVISION" HEAD; echo "$KITMAN_BASE_REVISION"')
        )

        expect(evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: `feature.txt\n${base}\n` }])
        expect(evidence?.baseline).toMatchObject({ revision: base, checks: [] })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('has the whole check run at the baseline when it fails', () =>
      Effect.gen(function* () {
        const { evidence } = yield* verifying(affecting('exit 1', 'echo whole; exit 1'))

        expect(evidence?.head.checks).toMatchObject([{ command: 'exit 1', status: 'failed' }])
        expect(evidence?.baseline?.checks).toMatchObject([
          {
            command: 'echo whole; exit 1',
            status: 'failed',
            outputTail: 'whole\n'
          }
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('is the whole check on a head with the tree of its baseline, where nothing is affected', () =>
      Effect.gen(function* () {
        const { evidence } = yield* verifying(affecting('exit 1'), { revision: 'origin/main' })

        expect(evidence?.head.checks).toMatchObject([{ command: 'echo whole', status: 'passed' }])
        expect(evidence?.baseline).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('runs nothing, at the head or the baseline, on a tree a Build passed it on', () =>
      Effect.gen(function* () {
        const { evidence } = yield* verifying(affecting('exit 1', 'exit 2'), {
          known: ({ tree }) => [{ tree, name: 'test', command: 'exit 1', passed: true }]
        })

        expect(evidence?.head.checks).toEqual([])
        expect(evidence?.baseline?.checks).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('has the whole check run at the baseline when the pass a Build stored skipped a test', () =>
      Effect.gen(function* () {
        const { evidence } = yield* verifying(affecting('exit 1'), {
          known: ({ tree }) => [
            {
              tree,
              name: 'test',
              command: 'exit 1',
              passed: true,
              evidence: {
                name: 'test',
                command: 'exit 1',
                status: 'passed',
                durationMs: 1,
                outputTail: '',
                tests: { reports: 1, passed: 0, failed: 0, skipped: 1, skippedTests: ['a skips'], ranDigests: [] }
              }
            }
          ]
        })

        expect(evidence?.head.checks).toEqual([])
        expect(evidence?.baseline?.checks).toMatchObject([{ command: 'echo whole', status: 'passed' }])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('has the whole check run at the baseline when what is stored of it failed', () =>
      Effect.gen(function* () {
        const { evidence } = yield* verifying(affecting('exit 1'), {
          known: ({ tree }) => [{ tree, name: 'test', command: 'exit 1' }]
        })

        expect(evidence?.head.checks).toEqual([])
        expect(evidence?.baseline?.checks).toMatchObject([{ command: 'echo whole', status: 'passed' }])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('does not run on a tree the whole check ran on', () =>
      Effect.gen(function* () {
        const { evidence } = yield* verifying(affecting('exit 1', 'exit 2'), {
          known: ({ tree, baselineTree }) => [
            { tree, name: 'test', command: 'exit 2' },
            { tree: baselineTree, name: 'test', command: 'exit 2' }
          ]
        })

        expect(evidence?.head.checks).toEqual([])
        expect(evidence?.baseline?.checks).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    describe('and skips a test there', () => {
      const testcase = (file: string, name: string, outcome: 'passed' | 'skipped' | 'failed' = 'passed') =>
        `<testcase classname="${file}" name="${name}">${{ passed: '', skipped: '<skipped/>', failed: '<failure/>' }[outcome]}</testcase>`

      const reads = 'pkg/reads.test.ts'
      const other = 'pkg/other.test.ts'

      /** At the baseline, reports `atBase` of each test file that git says changed, and prints those files. */
      const skipping = (head: string, atBase: Readonly<Record<string, string>> = {}, more = '') => ({
        name: 'test',
        command: [
          'report="$KITMAN_RUN_FILES_DIR/junit.xml"',
          `if test -f feature.txt; then printf '%s' '${head}' > "$report"; ${more} exit; fi`,
          'for file in $(git diff --name-only "$KITMAN_BASE_REVISION" HEAD); do echo "$file"; case "$file" in',
          ...Object.entries(atBase).map(([file, cases]) => `${file}) printf '%s' '${cases}' >> "$report";;`),
          'esac; done'
        ].join('\n'),
        fullCommand: `printf '%s' '${Object.values(atBase).join('')}' > "$KITMAN_RUN_FILES_DIR/junit.xml"; echo whole`
      })

      const verifySkipping = (
        check: VerificationWorkUnit['checks'][number],
        options: {
          readonly files?: Readonly<Record<string, string>>
          readonly checks?: VerificationWorkUnit['checks']
          readonly known?: (host: { readonly tree: string; readonly baselineTree: string }) => readonly KnownEvidence[]
          readonly sandbox?: Parameters<typeof verificationExecutor>[0]['sandbox']
        } = {}
      ) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* withManifest(options.files ?? { [reads]: 'reads', [other]: 'other' })
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed(options.known?.(host) ?? []),
            ...(options.sandbox === undefined ? undefined : { sandbox: options.sandbox })
          })({ ...work(host.origin, host.revision), checks: [...(options.checks ?? []), check] })

          expect(outcome.failureSummary).toBeUndefined()

          return { evidence: outcome.evidence, host }
        })

      it.effect('asks the baseline only of the files that hold those tests, and reports one that ran there', () =>
        Effect.gen(function* () {
          const check = skipping(testcase(reads, 'reads', 'skipped') + testcase(other, 'passes'), {
            [reads]: testcase(reads, 'reads'),
            [other]: testcase(other, 'passes')
          })

          const { evidence, host } = yield* verifySkipping(check)

          expect(evidence?.baseline).toMatchObject({
            tree: host.baselineTree,
            checks: [{ name: 'test', status: 'passed', outputTail: `${reads}\n`, tests: { passed: 1 } }]
          })
          // Neither the whole check's evidence nor that of what a change affects.
          expect([check.command, check.fullCommand]).not.toContain(evidence?.baseline?.checks[0]?.command)
          expect(evidence?.head.checks).toMatchObject([
            {
              status: 'passed',
              tests: {
                skippedRerun: { skippedTests: [`${reads} > reads`] },
                skipsSince: {
                  baselineTree: host.baselineTree,
                  skippedSinceBaseline: [`${reads} > reads`],
                  newNotRun: []
                }
              }
            }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('reports none that the baseline skips too, beside checks that run whole there', () =>
        Effect.gen(function* () {
          const history = { name: 'history', command: 'git rev-parse HEAD' }

          const { evidence } = yield* verifySkipping(
            skipping(testcase(reads, 'reads', 'skipped') + testcase(other, 'passes'), {
              [reads]: testcase(reads, 'reads', 'skipped')
            }),
            { checks: [history] }
          )

          expect(evidence?.baseline?.checks).toMatchObject([
            { name: 'history', outputTail: `${evidence?.baseline?.revision}\n` },
            { name: 'test', outputTail: `${reads}\n` }
          ])
          expect(evidence?.head.checks[1]?.tests).toMatchObject({
            skipsSince: { skippedSinceBaseline: [], newNotRun: [] }
          })
          expect(evidence?.head.checks[1]?.tests).not.toHaveProperty('skippedRerun')
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('reports a new test it skipped, running nothing at the baseline for one in a new file', () =>
        Effect.gen(function* () {
          const inNewFile = yield* verifySkipping(skipping(testcase('feature.txt', 'fresh', 'skipped')))

          expect(inNewFile.evidence?.baseline?.checks).toEqual([])
          expect(inNewFile.evidence?.head.checks[0]?.tests?.skipsSince).toMatchObject({
            skippedSinceBaseline: [],
            newNotRun: ['feature.txt > fresh']
          })

          const inOldFile = yield* verifySkipping(
            skipping(testcase(reads, 'fresh', 'skipped'), { [reads]: testcase(reads, 'reads') })
          )

          expect(inOldFile.evidence?.baseline?.checks).toMatchObject([{ outputTail: `${reads}\n` }])
          expect(inOldFile.evidence?.head.checks[0]?.tests?.skipsSince).toMatchObject({
            skippedSinceBaseline: [],
            newNotRun: [`${reads} > fresh`]
          })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('asks nothing of the baseline for a test another check ran at the head', () =>
        Effect.gen(function* () {
          const { evidence } = yield* verifySkipping(skipping(testcase(reads, 'reads', 'skipped')), {
            checks: [
              { name: 'lone', command: `printf '%s' '${testcase(reads, 'reads')}' > "$KITMAN_RUN_FILES_DIR/junit.xml"` }
            ]
          })

          expect(evidence?.baseline?.checks).toMatchObject([{ name: 'lone' }])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('has the whole check run at the baseline when a report names no file for one', () =>
        Effect.gen(function* () {
          const check = skipping(testcase('db', 'reads', 'skipped'), { [reads]: testcase('db', 'reads') })
          const { evidence } = yield* verifySkipping(check)

          expect(evidence?.baseline?.checks).toMatchObject([{ command: check.fullCommand, outputTail: 'whole\n' }])
          expect(evidence?.head.checks[0]?.tests).toMatchObject({ skippedRerun: { skippedTests: ['db > reads'] } })
          expect(evidence?.head.checks[0]?.tests).not.toHaveProperty('skipsSince')
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect(
        'has the whole check run at the baseline, on its own history, when those files tell nothing of one',
        () =>
          Effect.gen(function* () {
            const wholeReport = testcase(reads, 'reads') + testcase(other, 'passes')

            const untold = [
              skipping(testcase(reads, 'reads', 'skipped')),
              {
                ...skipping(testcase(reads, 'reads', 'skipped')),
                command: `if test -f feature.txt; then printf '%s' '${testcase(reads, 'reads', 'skipped')}' > "$KITMAN_RUN_FILES_DIR/junit.xml"; else missing-script; fi`
              },
              // Its report is of another file.
              skipping(testcase(reads, 'reads', 'skipped'), { [reads]: testcase(other, 'passes') })
            ]

            for (const narrowed of untold) {
              const check = {
                ...narrowed,
                fullCommand: `printf '%s' '${wholeReport}' > "$KITMAN_RUN_FILES_DIR/junit.xml"; git rev-parse HEAD`
              }

              const { evidence } = yield* verifySkipping(check)

              expect(evidence?.baseline?.checks).toMatchObject([
                { command: check.fullCommand, outputTail: `${evidence?.baseline?.revision}\n`, tests: { passed: 2 } }
              ])
              expect(evidence?.head.checks[0]?.tests).toMatchObject({
                skippedRerun: { skippedTests: [`${reads} > reads`] }
              })
              expect(evidence?.head.checks[0]?.tests).not.toHaveProperty('skipsSince')
            }
          }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('has the whole check run at the baseline when a path a report names is of several files', () =>
        Effect.gen(function* () {
          const named = 'src/reads.test.ts'

          const check = {
            ...skipping(testcase(named, 'reads', 'skipped'), { ['a/' + named]: testcase(named, 'other') }),
            fullCommand: `printf '%s' '${testcase(named, 'reads')}' > "$KITMAN_RUN_FILES_DIR/junit.xml"`
          }

          const { evidence } = yield* verifySkipping(check, {
            files: { ['a/' + named]: 'reads', ['b/' + named]: 'reads' }
          })

          expect(evidence?.baseline?.checks).toMatchObject([{ command: check.fullCommand }])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('compares a skipped test its rerun fails with the whole check at the baseline', () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const marker = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-marker-' })}/ran-once`
          const failing = testcase(reads, 'reads', 'failed')
          const report = '"$KITMAN_RUN_FILES_DIR/junit.xml"'

          const check = {
            name: 'test',
            command: [
              `if test -f feature.txt && ! test -f ${marker}; then`,
              `touch ${marker}; printf '%s' '${testcase(reads, 'reads', 'skipped')}' > ${report}; exit; fi`,
              `printf '%s' '${failing}' > ${report}; exit 1`
            ].join('\n'),
            fullCommand: `printf '%s' '${failing}' > ${report}; echo whole; exit 1`
          }

          const { evidence } = yield* verifySkipping(check)

          expect(evidence?.head.checks).toMatchObject([
            { status: 'failed', tests: { failedTests: [`${reads} > reads`] } }
          ])
          expect(evidence?.baseline?.checks).toMatchObject([
            { command: check.fullCommand, status: 'failed', outputTail: 'whole\n' }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('reruns a skipped test no rerun has settled, without asking the baseline again', () =>
        Effect.gen(function* () {
          const id = `${reads} > reads`

          const reverified = (onRerun: 'passed' | 'skipped') => {
            const check = skipping(testcase(reads, 'reads', onRerun))

            return verifySkipping(check, {
              known: ({ tree, baselineTree }) => [
                {
                  tree,
                  name: 'test',
                  command: check.command,
                  evidence: {
                    name: 'test',
                    command: check.command,
                    status: 'passed',
                    exitCode: 0,
                    durationMs: 10,
                    outputTail: 'held',
                    tests: {
                      ...checkTests([testcase(reads, 'reads', 'skipped')]),
                      skippedRerun: { rerunFailed: true },
                      skipsSince: { baselineTree, skippedSinceBaseline: [id], newNotRun: [] }
                    }
                  }
                }
              ]
            })
          }

          const ran = yield* reverified('passed')

          expect(ran.evidence?.baseline?.checks).toEqual([])
          expect(ran.evidence?.head.checks).toMatchObject([{ rechecked: true, tests: { passed: 1, skippedTests: [] } }])
          expect(ran.evidence?.head.checks[0]?.tests).not.toHaveProperty('skippedRerun')

          const skipped = yield* reverified('skipped')

          expect(skipped.evidence?.baseline?.checks).toEqual([])
          expect(skipped.evidence?.head.checks[0]?.tests).toMatchObject({
            skippedRerun: { skippedTests: [id] },
            skipsSince: { baselineTree: skipped.host.baselineTree, skippedSinceBaseline: [id] }
          })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('asks the baseline of the files of its failed tests too when it fails', () =>
        Effect.gen(function* () {
          const check = skipping(
            testcase(reads, 'reads', 'skipped') + testcase(other, 'passes', 'failed'),
            { [reads]: testcase(reads, 'reads'), [other]: testcase(other, 'passes') },
            'exit 1;'
          )

          const { evidence } = yield* verifySkipping(check)

          expect(evidence?.head.checks).toMatchObject([
            {
              status: 'failed',
              tests: { failuresSince: { shared: false }, skipsSince: { skippedSinceBaseline: [`${reads} > reads`] } }
            }
          ])
          expect(evidence?.baseline?.checks).toMatchObject([
            { outputTail: `${other}\n${reads}\n`, tests: { passed: 2 } }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('compares with what Kitman holds of the baseline, of the whole check or of those files', () =>
        Effect.gen(function* () {
          const check = skipping(testcase(reads, 'reads', 'skipped'), { [reads]: testcase(reads, 'reads') })
          const first = yield* verifySkipping(check)
          const [asked] = first.evidence?.baseline?.checks ?? []
          const ran = { skippedTests: [], ranDigests: [testDigest(`${reads} > reads`)] }

          const ofFiles = yield* verifySkipping(check, {
            known: ({ baselineTree }) => [{ tree: baselineTree, name: 'test', command: asked?.command ?? '', ...ran }]
          })

          expect(ofFiles.evidence?.baseline?.checks).toEqual([])
          expect(ofFiles.evidence?.head.checks[0]?.tests).toMatchObject({
            skippedRerun: { skippedTests: [`${reads} > reads`] },
            skipsSince: { skippedSinceBaseline: [`${reads} > reads`] }
          })

          const ofWhole = yield* verifySkipping(check, {
            known: ({ baselineTree }) => [{ tree: baselineTree, name: 'test', command: check.fullCommand, ...ran }]
          })

          expect(ofWhole.evidence?.baseline?.checks).toEqual([])
          expect(ofWhole.evidence?.head.checks[0]?.tests).toMatchObject({
            skippedRerun: { skippedTests: [`${reads} > reads`] }
          })

          // Such evidence without a report says nothing of the tests, so the files run again.
          const ofNothing = yield* verifySkipping(check, {
            known: ({ baselineTree }) => [{ tree: baselineTree, name: 'test', command: asked?.command ?? '' }]
          })

          expect(ofNothing.evidence?.head.checks[0]?.tests).toMatchObject({
            skipsSince: { skippedSinceBaseline: [`${reads} > reads`] }
          })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('asks a baseline of the evidence Kitman holds for the head once', () =>
        Effect.gen(function* () {
          const check = skipping(testcase(reads, 'reads', 'skipped'), { [reads]: testcase(reads, 'reads') })
          const first = yield* verifySkipping(check)
          const [held] = first.evidence?.head.checks ?? []

          if (held?.tests?.skipsSince === undefined) return yield* Effect.die('the head was not compared')
          const { tests } = held

          const comparedWith = (baselineTreeOf: (host: { readonly baselineTree: string }) => string) =>
            verifySkipping(check, {
              known: host => [
                {
                  tree: host.tree,
                  name: 'test',
                  command: check.command,
                  evidence: {
                    ...held,
                    tests: {
                      ...tests,
                      skipsSince: { baselineTree: baselineTreeOf(host), skippedSinceBaseline: [], newNotRun: [] }
                    }
                  }
                }
              ]
            })

          const again = yield* comparedWith(host => host.baselineTree)

          expect(again.evidence).toMatchObject({ head: { checks: [] }, baseline: { checks: [] } })

          const moved = yield* comparedWith(() => 'an older baseline')

          expect(moved.evidence?.baseline?.checks).toMatchObject([{ outputTail: `${reads}\n` }])
          expect(moved.evidence?.head.checks).toMatchObject([
            {
              rechecked: true,
              tests: {
                skipsSince: {
                  baselineTree: moved.host.baselineTree,
                  skippedSinceBaseline: [`${reads} > reads`]
                }
              }
            }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )
    })
  })

  it.effect('completes a verify that has nothing to run, still naming what it would compare with', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, host.revision),
        checks: []
      })

      expect(outcome).toMatchObject({
        status: 'completed',
        evidence: { head: { tree: host.tree, checks: [] }, baseline: { tree: host.baselineTree, checks: [] } }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  const pipelineCheck = {
    name: 'platform-quality',
    command: 'printf %s "$DOCKER_HOST"',
    pipeline: true
  } as const

  it.effect('runs a pipeline on the head alone, with no baseline to compare it with', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const asked: string[][] = []

      const outcome = yield* verificationExecutor({
        rootDir,
        docker: fakeDaemon().docker,
        known: (_work, trees) => Effect.sync(() => void asked.push([...trees])).pipe(Effect.as([]))
      })({
        ...work(host.origin, host.revision),
        checks: [{ name: 'platform-quality', command: 'test -f feature.txt && echo ok', pipeline: true }]
      })

      expect(asked).toEqual([[host.tree]])
      expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'platform-quality', status: 'passed' }])
      expect(outcome.evidence?.baseline).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('a pipeline check', () => {
    it.effect(
      'has a repository of its own, which works where gitlab-ci-local copies it, with the target branch as origin/HEAD',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
          const target = (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim()

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: fakeDaemon().docker
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                ...pipelineCheck,
                // gitlab-ci-local copies the checkout, `.git` and all, into a job container without the Runner's clone.
                command: [
                  'cp -a . "$KITMAN_RUN_FILES_DIR/job"',
                  'cd "$KITMAN_RUN_FILES_DIR/job"',
                  'test -d .git',
                  'printf "%s|%s|%s|%s|%s" "$(git rev-parse HEAD)" "$(git rev-parse origin/HEAD)" "$(git remote get-url origin)" "$(git rev-parse --git-common-dir)" "$(git status --porcelain)"'
                ].join(' && ')
              }
            ]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'passed', outputTail: `${host.revision}|${target}|${host.origin}|.git|` }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('keeps the origin URL the Runner stored, not a credential the Runner user’s `insteadOf` adds', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const auth = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-gitauth-' })
        const config = `${auth}/config`

        // A path git can still fetch from, standing in for `https://user:token@forge/`.
        yield* fs.makeDirectory(`${auth}/user-token-secret`)
        yield* fs.symlink(host.origin, `${auth}/user-token-secret/origin`)
        yield* fs.writeFileString(config, `[url "${auth}/user-token-secret/origin"]\n\tinsteadOf = ${host.origin}\n`)
        vi.stubEnv('GIT_CONFIG_GLOBAL', config)

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          docker: fakeDaemon().docker
        })({
          ...work(host.origin, host.revision),
          checks: [{ ...pipelineCheck, command: '! grep -r token-secret .git && git config --get remote.origin.url' }]
        })

        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: `${host.origin}\n` }])
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.scoped, Effect.provide(BunServices.layer))
    )

    describe.skipIf(!checkoutsOnOtherFilesystem)('with the Runner’s root on another filesystem', () => {
      it.effect('still has a repository of its own, beside its checkout rather than in the temporary directory', () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge

          const rootDir = yield* fs.makeTempDirectoryScoped({
            directory: otherFilesystem,
            prefix: 'kitman-verify-replica-'
          })

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: fakeDaemon().docker
          })({
            ...work(host.origin, host.revision),
            checks: [{ ...pipelineCheck, command: 'git rev-parse HEAD' }]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: `${host.revision}\n` }])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )
    })

    it.effect(
      'runs at the baseline too where it failed at the head, so a failure the baseline shares is told (KIT-942)',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
          const fake = fakeDaemon()

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: fake.docker
          })({
            ...work(host.origin, host.revision),
            checks: [
              { name: 'test', command: 'test -f feature.txt' },
              { ...pipelineCheck, command: 'test -f missing.txt' }
            ]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'test', status: 'passed' },
            { name: 'platform-quality', status: 'failed' }
          ])
          expect(outcome.evidence?.baseline?.checks).toMatchObject([
            { name: 'test', status: 'failed' },
            { name: 'platform-quality', status: 'failed' }
          ])
          expect(fake.started.map(started => started.id)).toEqual(['verification-1', 'verification-1-baseline'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(
      'rechecks a head-only pipeline failure on a fresh daemon and records the failed tests as flaky when it passes',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
          const marker = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-pipeline-flake-' })
          const fake = fakeDaemon()

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: fake.docker
          })({
            ...work(host.origin, host.revision),
            checks: [
              { name: 'test', command: 'test -f feature.txt' },
              {
                ...pipelineCheck,
                command: [
                  `if test -f feature.txt && ! test -f '${marker}/flaked'; then`,
                  `touch '${marker}/flaked'`,
                  "echo ' FAIL  |@kitman/application| src/program-run.store.contract.test.ts > takes a due default'",
                  'exit 1',
                  'fi',
                  'echo ok'
                ].join('\n')
              }
            ]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'test', status: 'passed' },
            {
              name: 'platform-quality',
              status: 'passed',
              tests: {
                environmentFailure: {
                  failedTests: ['src/program-run.store.contract.test.ts > takes a due default']
                }
              }
            }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(
      'keeps a head-only pipeline failure failed when it fails again on a fresh daemon with its own repository',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
          const fake = fakeDaemon()

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: fake.docker
          })({
            ...work(host.origin, host.revision),
            checks: [
              { name: 'test', command: 'test -f feature.txt' },
              {
                ...pipelineCheck,
                command: [
                  'test -d .git || exit 2',
                  'if test -f feature.txt; then',
                  "echo ' FAIL  |@kitman/application| src/release-records.contract.test.ts > records a release'",
                  'exit 1',
                  'fi',
                  'echo ok'
                ].join('\n')
              }
            ]
          })

          const pipeline = outcome.evidence?.head.checks[1]

          expect(pipeline).toMatchObject({
            name: 'platform-quality',
            status: 'failed',
            tests: {
              failedTests: ['src/release-records.contract.test.ts > records a release'],
              environmentJudged: true
            }
          })
          expect(pipeline?.tests?.environmentFailure).toBeUndefined()
          expect(fake.started.map(started => started.id)).toEqual([
            'verification-1',
            'verification-1-baseline',
            'verification-1-rerun-2'
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(
      'rechecks a head pipeline failure directly on a fresh daemon when baseline passing evidence is already known',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
          const marker = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-pipeline-known-' })
          const fake = fakeDaemon()

          const command = [
            `if test -f feature.txt && ! test -f '${marker}/flaked'; then`,
            `touch '${marker}/flaked'`,
            "echo ' FAIL  |@kitman/application| src/host-effect.contract.test.ts > a backport starts its own'",
            'exit 1',
            'fi',
            'echo ok'
          ].join('\n')

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([{ tree: host.baselineTree, name: pipelineCheck.name, command }]),
            docker: fake.docker
          })({
            ...work(host.origin, host.revision),
            checks: [
              { name: 'test', command: 'test -f feature.txt' },
              { ...pipelineCheck, command }
            ]
          })

          expect(outcome.evidence?.head.checks[1]).toMatchObject({
            name: 'platform-quality',
            status: 'passed',
            tests: {
              environmentFailure: {
                failedTests: ['src/host-effect.contract.test.ts > a backport starts its own']
              },
              environmentJudged: true
            }
          })
          expect(fake.started.map(started => started.id)).toEqual(['verification-1', 'verification-1-rerun-2'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'rechecks a head-only pipeline failure on a fresh daemon and Postgres when kitman.config.ts gives a check one',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* withManifest(postgresFor(['test', pipelineCheck.name]))
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
          const marker = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-pipeline-pg-' })
          const fake = fakeDaemon()
          const startedPostgres: string[] = []

          const postgres: StartCheckPostgres = id =>
            Effect.sync(() => {
              startedPostgres.push(id)

              return {
                container: `pg-${id}`,
                hostPort: 15_432 + startedPostgres.length,
                user: 'kitman',
                password: 'pw'
              }
            })

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            resolveChecks: givenChecks,
            postgres,
            docker: fake.docker
          })({
            ...work(host.origin, host.revision),
            checks: [
              { name: 'test', command: 'test -f feature.txt' },
              {
                ...pipelineCheck,
                command: [
                  'test -n "$POSTGRES_URL" || exit 2',
                  `if test -f feature.txt && ! test -f '${marker}/flaked'; then`,
                  `touch '${marker}/flaked'`,
                  "echo ' FAIL  |@kitman/application| src/program-run.store.contract.test.ts > takes a due default'",
                  'exit 1',
                  'fi',
                  'echo ok'
                ].join('\n')
              }
            ]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'test', status: 'passed' },
            {
              name: 'platform-quality',
              status: 'passed',
              tests: {
                environmentFailure: {
                  failedTests: ['src/program-run.store.contract.test.ts > takes a due default']
                },
                environmentJudged: true
              }
            }
          ])
          expect(fake.started.map(started => started.id)).toEqual([
            'verification-1',
            'verification-1-baseline',
            'verification-1-rerun-2'
          ])
          expect(startedPostgres).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-2'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('runs on the head alone beside other checks when it passes there, and the baseline runs without it', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const fake = fakeDaemon()

        const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]), docker: fake.docker })({
          ...work(host.origin, host.revision),
          checks: [{ name: 'test', command: 'test -f feature.txt' }, pipelineCheck]
        })

        expect(outcome.evidence?.head.checks.map(check => check.name)).toEqual(['test', 'platform-quality'])
        expect(outcome.evidence?.baseline?.checks).toMatchObject([{ name: 'test', status: 'failed' }])
        expect(fake.started.map(started => started.id)).toEqual(['verification-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(
      'fails the verification, rather than reaching the host’s Docker, when the Runner has no daemon for it',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

          const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
            ...work(host.origin, host.revision),
            checks: [pipelineCheck]
          })

          expect(outcome.status).toBe('failed')
          expect(outcome.failureSummary).toContain('checkDockerImage setting')
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(
      'on the host, gets its own daemon and a Docker and gitlab-ci-local config of its own, and none of the Runner’s, while a plain check gets the Runner’s Docker proxy',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
          const fake = fakeDaemon()

          vi.stubEnv('DOCKER_HOST', 'unix:///var/run/docker.sock')
          vi.stubEnv('DOCKER_CONFIG', '/home/operator/.docker')
          vi.stubEnv('GCL_VARIABLE', 'DEPLOY_TOKEN=deploy-secret')
          vi.stubEnv('SSH_AUTH_SOCK', '/run/user/1000/ssh-agent.sock')

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: fake.docker,
            hostDocker: checkId => Effect.succeed({ DOCKER_HOST: `unix:///run/kitman/${checkId}/docker.sock` })
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                ...pipelineCheck,
                command: [
                  'printf "%s|%s|%s|%s\\n" "$DOCKER_HOST" "${GCL_VARIABLE-unset}" "${SSH_AUTH_SOCK-unset}" "$(ls -A "$GCL_HOME")"',
                  'cat "$DOCKER_CONFIG/config.json"'
                ].join('; ')
              },
              { name: 'plain', command: 'printf %s "$DOCKER_HOST"' }
            ]
          })

          const [pipeline, plain] = outcome.evidence?.head.checks ?? []
          const [line, config] = pipeline?.outputTail.split('\n') ?? []

          expect(line).toBe('tcp://127.0.0.1:23751|unset|unset|')
          expect(decodeJsonStringSync(config ?? '')).toEqual({})
          expect(plain?.outputTail).toBe('unix:///run/kitman/verification-1/docker.sock')
          // The pipeline runs on the head alone.
          expect(fake.started).toEqual([{ id: 'verification-1', network: 'open' }])
          expect(fake.stopped).toEqual(['verification-1'])
        }).pipe(
          Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())),
          Effect.scoped,
          Effect.provide(BunServices.layer)
        )
    )
  })

  it.effect('compares with the default branch once the baseline branch has gone', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, host.revision),
        baseline: 'origin/merged-and-deleted'
      })

      expect(outcome.status).toBe('completed')
      expect(outcome.evidence?.baseline).toMatchObject({ tree: host.baselineTree })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails the verification when the install fails, rather than every check at head and baseline', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* withManifest({
        ...bunProject('exit 7')
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })(
        work(host.origin, host.revision)
      )

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toContain('`bun install --frozen-lockfile` failed')
      expect(outcome.evidence).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reads the tests of the JUnit reports a check leaves in its files directory, at head and baseline', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      // The second test is skipped only on the head, where feature.txt is.
      const report = [
        'skip=$(test -f feature.txt && echo "<skipped/>")',
        `printf '<testsuites><testsuite name="a.test.ts"><testcase classname="a.test.ts" name="runs"/><testcase classname="a.test.ts" name="needs docker">%s</testcase></testsuite></testsuites>' "$skip" > "$KITMAN_RUN_FILES_DIR/junit.xml"`
      ].join('\n')

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, host.revision),
        checks: [
          { name: 'test', command: report },
          {
            name: 'lint',
            command: 'echo "<testcase name=\\"x\\"><skipped/></testcase>" > "$KITMAN_RUN_FILES_DIR/x.xml"'
          }
        ]
      })

      expect(outcome.evidence?.head.checks.map(check => check.tests)).toEqual([
        {
          reports: 1,
          passed: 1,
          failed: 0,
          skipped: 1,
          skippedTests: ['a.test.ts > needs docker'],
          ranDigests: [testDigest('a.test.ts > runs')],
          skippedRerun: { skippedTests: ['a.test.ts > needs docker'] }
        },
        // Not named as a test report, so not read as one.
        { reports: 0, passed: 0, failed: 0, skipped: 0, skippedTests: [], ranDigests: [] }
      ])
      expect(outcome.evidence?.baseline?.checks[0]?.tests).toMatchObject({ passed: 2, skipped: 0 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('names a failed check’s failing tests, though its output goes on past them', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const failsThenPrints = [
        `printf '<testcase classname="a.test.ts" name="adds"><failure/></testcase><testcase classname="a.test.ts" name="sends token=hunter3hunter3"><failure/></testcase>' > "$KITMAN_RUN_FILES_DIR/junit.xml"`,
        "echo ' FAIL  a.test.ts > adds'",
        "echo 'suite | (fail) outer > token=hunter2hunter2 [0.10ms]'",
        'i=0; while [ $i -lt 3000 ]; do echo "still printing, well past what the tail keeps"; i=$((i+1)); done',
        'exit 1'
      ].join('\n')

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, host.revision),
        checks: [
          { name: 'test', command: failsThenPrints },
          { name: 'passes', command: "echo '(fail) printed by a test of the reporter [0.10ms]'" }
        ]
      })

      const [failed, passed] = outcome.evidence?.head.checks ?? []

      expect(failed?.outputTail).not.toContain('FAIL')
      expect(failed?.tests?.failedTests).toEqual([
        'a.test.ts > adds',
        'a.test.ts > sends [REDACTED:credential]',
        'outer > [REDACTED:credential]'
      ])
      expect(passed?.tests?.failedTests).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'names the parallel commands a failed check ran that failed, with their output, though others print after',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

        const parallel = [
          "echo 'bun run test:vitest   | $ vitest run'",
          "echo 'bun run test:ci-job   | (fail) ci-job > keeps the token=hunter2hunter2 [1.00ms]'",
          'echo \'bun run test:ci-job   | error: script "test:ci-job" exited with code 1\'',
          "echo 'bun run test:ci-job   | Exited with code 1'",
          "echo 'bun run test:platform | Signaled: SIGKILL'",
          'i=0; while [ $i -lt 3000 ]; do echo "bun run test:vitest   | ✓ a passing test $i"; i=$((i+1)); done',
          "echo 'bun run test:vitest   |  Tests  6401 passed (6401)'",
          "echo 'bun run test:vitest   | Done in 90s'",
          'echo \'error: script "test:suites" exited with code 1\'',
          'exit 1'
        ].join('\n')

        const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
          ...work(host.origin, host.revision),
          checks: [{ name: 'test', command: parallel }]
        })

        const tail = outcome.evidence?.head.checks[0]?.outputTail ?? ''

        expect(tail).toMatch(
          /^Failed in parallel: `bun run test:ci-job` exited with code 1; `bun run test:platform` was signaled SIGKILL\.\n/u
        )
        expect(tail).toContain('(fail) ci-job > keeps the [REDACTED:credential]')
        expect(tail).not.toContain('hunter2hunter2')
        expect(tail).toContain('Tests  6401 passed')
        expect(tail.endsWith('error: script "test:suites" exited with code 1\n')).toBe(true)
        expect(tail.length).toBeLessThanOrEqual(8000)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('runs nothing a tree already has evidence for, so the baseline runs once per tree', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const unit = work(host.origin, host.revision)

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () =>
          Effect.succeed([
            ...unit.checks.map(check => ({ tree: host.baselineTree, name: check.name, command: check.command })),
            { tree: host.tree, name: 'lint', command: unit.checks[1]?.command ?? '' }
          ])
      })(unit)

      expect(outcome.evidence?.head.checks.map(check => check.name)).toEqual(['test', 'version'])
      expect(outcome.evidence?.baseline?.checks).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('when the Runner preloads libraries', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it.effect('runs checks without them, so evidence does not depend on the replica', () => {
      vi.stubEnv('LD_PRELOAD', 'kitman-test-preload.so')
      vi.stubEnv('DYLD_INSERT_LIBRARIES', 'kitman-test-preload.dylib')

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const main = (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim()

        const unit = {
          ...work(host.origin, main),
          checks: [{ name: 'env', command: 'echo "${LD_PRELOAD-unset} ${DYLD_INSERT_LIBRARIES-unset}"' }]
        }

        const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })(unit)

        expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual(['unset unset\n'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    })
  })

  describe('when the Runner has a Claude subscription', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it.effect('runs checks without it', () => {
      vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-planted')

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const main = (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim()

        const unit = {
          ...work(host.origin, main),
          checks: [{ name: 'env', command: 'echo "${CLAUDE_CODE_OAUTH_TOKEN-unset}"' }]
        }

        const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })(unit)

        expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual(['unset\n'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    })
  })

  it.effect('verifying the default branch itself needs no separate baseline', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const main = (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim()

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })(work(host.origin, main))

      expect(outcome.evidence?.head.tree).toBe(host.baselineTree)
      expect(outcome.evidence?.baseline).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('takes the Run base branch as the baseline when the work names one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, host.revision),
        baseline: 'origin/feature'
      })

      expect(outcome.evidence?.head.tree).toBe(host.tree)
      expect(outcome.evidence?.baseline).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reports the commit it checked, not the branch it was asked for', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })(
        work(host.origin, 'origin/feature')
      )

      expect(outcome.evidence?.head).toMatchObject({ revision: host.revision, tree: host.tree })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('on a shared Runner', () => {
    /** Where the Runner keeps what its checks must not read, under a temporary root. */
    const runnerState = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const config = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-config-' })
      const bundleCache = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-bundles-' })
      const authStore = path.join(config, 'auth.json')

      yield* fs.writeFileString(authStore, '{"privateKey":"runner-secret"}')

      return { rootDir, runner: { workRoot: rootDir, bundleCache, kitmanConfigDir: config, authStore } }
    })

    /** Stands in for srt: keeps each settings file it is given, then runs the command on this host. */
    const recordingSrt = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
      const script = `${dir}/srt`

      // Builtins only: a host's tool shims can wrap coreutils and write warnings into the check output.
      yield* fs.writeFileString(
        script,
        `n=0; for f in ${dir}/settings-*; do [ -e "$f" ] && n=$((n + 1)); done; while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < "$2" > ${dir}/settings-$n.json; shift 3; exec "$@"\n`
      )

      const settings = Effect.gen(function* () {
        const files = (yield* fs.readDirectory(dir)).filter(file => file.startsWith('settings-')).sort()

        return yield* Effect.forEach(files, file =>
          fs.readFileString(`${dir}/${file}`).pipe(Effect.flatMap(decodeJsonString))
        )
      })

      return { srtCommand: ['sh', script] as const, settings }
    })

    it.effect('tells a sandboxed check which sandbox it runs in', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt

        const unit = {
          ...work(host.origin, host.revision),
          checks: [{ name: 'sandbox', command: 'printf %s "$KITMAN_CHECK_SANDBOX"' }]
        }

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
        })(unit)

        expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual(['srt'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect.each(['host', 'srt', 'docker'] as const)(
      'gives a check in %s the thread budget, over the Runner’s own values',
      backend =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState
          const srt = yield* recordingSrt

          yield* withRunnerEnv('GOMAXPROCS', '64')

          const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-docker-' })

          yield* fs.writeFileString(`${bin}/docker`, fakeDocker)
          yield* fs.chmod(`${bin}/docker`, 0o755)
          yield* withRunnerEnv('PATH', `${bin}:${runnerEnv('PATH') ?? ''}`)

          const sandbox = {
            host: undefined,
            srt: { backend: 'srt' as const, srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner },
            docker: {
              backend: 'docker' as const,
              docker: { containers: yield* dockerContainerRunner, image: 'kitman/agent@sha256:abc' },
              runnerId: 'runner-1',
              apiUrl: 'https://kitman.test',
              runner
            }
          }[backend]

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            threadBudget: 3,
            ...(sandbox === undefined ? undefined : { sandbox })
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                name: 'env',
                command: 'printf %s "$GOMAXPROCS $RAYON_NUM_THREADS $UV_THREADPOOL_SIZE $VITEST_MAX_WORKERS"'
              }
            ]
          })

          expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual(['3 3 3 3'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('gives a check in srt the Runner’s PATH and HOME, and none of the rest of its environment', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt

        yield* Effect.acquireRelease(
          Effect.sync(() => setRunnerEnv('RUNNER_ONLY_TOKEN', 'runner-secret')),
          () => Effect.sync(() => setRunnerEnv('RUNNER_ONLY_TOKEN', undefined))
        )

        const unit = {
          ...work(host.origin, host.revision),
          checks: [{ name: 'env', command: 'printf %s "${RUNNER_ONLY_TOKEN-unset} ${HOME:+home} ${PATH:+path}"' }]
        }

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
        })(unit)

        expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual(['unset home path'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('runs each check through srt under its Run’s agent policy, at the head and the baseline', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt
        const unit = work(host.origin, host.revision)

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
        })(unit)

        expect(outcome.evidence?.head.checks.map(check => [check.name, check.status, check.outputTail])).toEqual([
          ['test', 'passed', 'ok\n'],
          ['lint', 'failed', '[REDACTED:credential]\n'],
          ['version', 'passed', '1\n']
        ])

        const settings = yield* srt.settings
        const head = `${rootDir}/runs/run-1/verification-1`
        const baseline = `${rootDir}/runs/run-1/verification-1-baseline`

        expect(settings).toHaveLength(unit.checks.length * 2)
        expect(settings[0]).toMatchObject({
          network: {
            allowedDomains: ['kitman.test', ...PackageRegistryHosts, 'github.com'],
            strictAllowlist: true
          },
          filesystem: {
            denyRead: expect.arrayContaining(['~', '~/.ssh', rootDir, runner.bundleCache, runner.kitmanConfigDir]),
            allowRead: expect.arrayContaining([`${rootDir}/repos/repo-1`, head]),
            allowWrite: expect.arrayContaining([head])
          }
        })
        expect(settings.at(-1)).toMatchObject({
          filesystem: { allowRead: expect.arrayContaining([baseline]) }
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('gives a check in srt a temp directory of its own to write, leaving srt the Runner’s', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt
        const launcherTmp = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-launcher-' })}/tmpdir`
        const runnerTmp = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-runner-tmp-' })

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: {
            backend: 'srt',
            srtCommand: [
              'sh',
              '-c',
              'printf %s "$TMPDIR" > "$0"; exec env TMPDIR=/tmp/srt "$@"',
              launcherTmp,
              ...srt.srtCommand
            ],
            apiUrl: 'https://kitman.test',
            runner
          }
        })({ ...work(host.origin, host.revision), checks: [{ name: 'scratch', command: 'printf %s "$TMPDIR"' }] }).pipe(
          asRunnerWithTmpdir(runnerTmp)
        )

        const own = outcome.evidence?.head.checks[0]?.outputTail ?? ''

        expect(own).not.toBe('/tmp/srt')
        expect(yield* fs.readFileString(launcherTmp)).toBe(runnerTmp)
        expect((yield* srt.settings)[0]).toMatchObject({ filesystem: { allowWrite: expect.arrayContaining([own]) } })
        expect(yield* fs.exists(own)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('lets a check in srt reach the hosts its Team and RepoBinding allow', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt
        const unit = { ...work(host.origin, host.revision), hosts: ['rune.example.com', '*.rune.dev'] }

        yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
        })(unit)

        expect((yield* srt.settings)[0]).toMatchObject({
          network: { allowedDomains: expect.arrayContaining(['kitman.test', 'rune.example.com', '*.rune.dev']) }
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live("lets a base sync's after-merge in srt reach what Kitman and its repository allow", () =>
      Effect.gen(function* () {
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt
        const repository = yield* checkedOrigin({ main: {}, feature: {} })
        yield* runCommand('git', ['clone', '--quiet', repository.url, `${rootDir}/worktree`])
        yield* settleCheckout(`${rootDir}/worktree`)

        yield* afterMergeRunner({
          backend: 'srt',
          srtCommand: srt.srtCommand,
          apiUrl: 'https://kitman.test',
          runner
        })(
          { ...syncWork(repository), hosts: ['listed.example'] },
          { hosts: ['repository.example'], privateHosts: [] },
          `${rootDir}/worktree`,
          { command: 'true' },
          [],
          undefined
        )

        expect((yield* srt.settings).at(-1)).toMatchObject({
          network: { allowedDomains: expect.arrayContaining(['listed.example', 'repository.example']) }
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      "lets a check, a command and a measure in srt reach the hosts the base branch's kitman.config.ts names, holding the Run to its constraints",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState
          const srt = yield* recordingSrt
          const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-elsewhere-' })

          const git = (...args: string[]) =>
            runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

          yield* runCommand('git', ['clone', '--quiet', host.origin, elsewhere])
          yield* fs.writeFileString(
            `${elsewhere}/kitman.config.ts`,
            "import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ checks: { greet: 'printf hi' }, commands: { hello: 'printf hello' }, network: ['registry.acme.test'], constraints: ['No new dependencies'] })\n"
          )
          yield* git('add', '--all')
          yield* git('commit', '--quiet', '-m', 'config')
          yield* git('push', '--quiet', 'origin', 'main')

          const held: ProfileConstraints[] = []

          const executor = verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            resolveChecks: (_work, profile) => Effect.succeed({ checks: profile?.checks ?? [] }),
            holdConstraints: (_work, profile) => Effect.sync(() => (held.push(profile), { added: [] })),
            sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
          })

          const unit = { ...work(host.origin, host.revision), baseline: 'origin/main', hosts: ['rune.example.com'] }
          const checked = yield* executor(unit)
          const commanded = yield* executor({ ...unit, id: 'verification-2', checks: [], command: { run: 'hello' } })
          const commandSettings = (yield* srt.settings).length
          const absent = yield* executor({ ...unit, id: 'verification-4', checks: [], command: { run: 'absent' } })

          const measured = yield* executor({
            ...unit,
            id: 'verification-3',
            checks: [],
            measure: {
              base: 'origin/main',
              plan: { command: "echo '{}'", metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] },
              samples: 1,
              calibrate: false
            }
          })

          expect(checked.evidence?.head.checks).toMatchObject([{ name: 'greet', status: 'passed' }])
          expect(held).toEqual(
            Array.from({ length: 4 }, () => ({
              file: 'kitman.config.ts',
              constraints: ['No new dependencies'],
              platform: 'linux',
              branch: 'main'
            }))
          )
          expect(absent.evidence?.commanded).toEqual({ status: 'missing' })
          expect(commanded.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })
          expect(measured.failureSummary).toBeUndefined()
          expect((yield* srt.settings).length).toBeGreaterThan(commandSettings)

          const settings = yield* srt.settings

          expect(settings.length).toBeGreaterThan(1)

          for (const used of settings)
            expect(used).toMatchObject({
              network: { allowedDomains: expect.arrayContaining(['rune.example.com', 'registry.acme.test']) }
            })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live("reaches none of the repository's private hosts from srt, and says so where a check fails", () =>
      Effect.gen(function* () {
        const { rootDir, runner } = yield* runnerState
        const srt = yield* recordingSrt

        const repository = yield* checkedOrigin({
          main: {
            'kitman.config.ts':
              "import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ network: ['registry.acme.test', { host: '10.0.0.4:5432', private: true }] })\n"
          },
          feature: {}
        })

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          resolveChecks: ({ checks }) => Effect.succeed({ checks }),
          sandbox: { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
        })(
          checkedWork(repository, [
            { name: 'passes', command: 'echo fine' },
            { name: 'fails', command: 'echo refused; exit 1' }
          ])
        )

        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'passes', status: 'passed', outputTail: 'fine\n' },
          {
            name: 'fails',
            status: 'failed',
            outputTail:
              'refused\nsrt ignores the private hosts in kitman.config.ts, which only the vm sandbox reaches: 10.0.0.4:5432\n'
          }
        ])

        for (const settings of yield* srt.settings) {
          expect(settings).toMatchObject({
            network: { allowedDomains: expect.arrayContaining(['registry.acme.test']) }
          })
          expect(settings).not.toMatchObject({ network: { allowedDomains: expect.arrayContaining(['10.0.0.4:5432']) } })
        }
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      "runs a check, a command and a measure where the platform the base branch's kitman.config.ts names runs",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState
          const srt = yield* recordingSrt
          const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-elsewhere-' })

          const git = (...args: string[]) =>
            runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

          yield* runCommand('git', ['clone', '--quiet', host.origin, elsewhere])
          yield* fs.writeFileString(
            `${elsewhere}/kitman.config.ts`,
            "import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository({ checks: { greet: 'printf hi' }, commands: { hello: 'printf hello' }, sandbox: { platform: 'macos' } })\n"
          )
          yield* git('add', '--all')
          yield* git('commit', '--quiet', '-m', 'config')
          yield* git('push', '--quiet', 'origin', 'main')

          const executorOf = (projectPlatforms: readonly ProjectPlatform[]) =>
            verificationExecutor({
              rootDir,
              known: () => Effect.succeed([]),
              resolveChecks: (_work, profile) => Effect.succeed({ checks: profile?.checks ?? [] }),
              projectPlatforms,
              sandbox: projectPlatform =>
                projectPlatform === 'macos'
                  ? { backend: 'srt', srtCommand: srt.srtCommand, apiUrl: 'https://kitman.test', runner }
                  : undefined
            })

          const unit = { ...work(host.origin, host.revision), baseline: 'origin/main' }
          const ranInSrt = Effect.map(srt.settings, settings => settings.length)

          expect(yield* executorOf(['linux'])(unit)).toEqual({
            status: 'failed',
            failureSummary: expect.stringContaining('is a macOS project')
          })
          expect(yield* ranInSrt).toBe(0)

          const mac = executorOf(['macos', 'linux'])
          expect((yield* mac(unit)).evidence?.head.checks).toMatchObject([{ name: 'greet', status: 'passed' }])
          const afterChecks = yield* ranInSrt
          expect(afterChecks).toBeGreaterThan(0)

          yield* mac({ ...unit, id: 'verification-2', checks: [], command: { run: 'hello' } })
          const afterCommand = yield* ranInSrt
          expect(afterCommand).toBeGreaterThan(afterChecks)

          yield* mac({
            ...unit,
            id: 'verification-3',
            checks: [],
            measure: {
              base: 'origin/main',
              plan: { command: "echo '{}'", metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }] },
              samples: 1,
              calibrate: false
            }
          })
          expect(yield* ranInSrt).toBeGreaterThan(afterCommand)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('runs each check in a docker container with its checkout and clone mounted, and the egress proxy', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState

        const execs: Array<{
          readonly container: string
          readonly workdir: string
          readonly command: readonly string[]
        }> = []

        const mounts: Array<ContainerRun['mounts']> = []
        const proxies: string[][] = []

        const containers: ContainerRunner = {
          cpuTime: () => Effect.undefined,
          createInternalNetwork: () => Effect.void,
          run: run =>
            Effect.sync(() =>
              run.name.startsWith('kitman-egress-') ? void proxies.push([...run.command]) : void mounts.push(run.mounts)
            ),
          exec: exec => Effect.sync(() => (execs.push(exec), { exitCode: 0, output: 'ran' })),
          connect: () => Effect.void,
          disconnect: () => Effect.void,
          removeLabelled: () => Effect.void
        }

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          sandbox: {
            backend: 'docker',
            docker: { containers, image: 'kitman/agent@sha256:abc' },
            runnerId: 'runner-1',
            apiUrl: 'https://kitman.test',
            runner
          }
        })(work(host.origin, host.revision))

        const head = `${rootDir}/runs/run-1/verification-1`

        expect(outcome.evidence?.head.checks.map(check => check.outputTail)).toEqual(['ran', 'ran', 'ran'])
        expect(execs[2]).toMatchObject({ workdir: `${head}/app`, command: ['sh', '-c', 'cat VERSION'] })
        const clone = { source: `${rootDir}/repos/repo-1`, target: `${rootDir}/repos/repo-1`, readOnly: true }

        expect(mounts[0]).toContainEqual({ source: head, target: head })
        expect(mounts[0]).toContainEqual(clone)
        expect(mounts.at(-1)).toContainEqual(clone)
        expect(proxies[0]?.at(-1)).toBe(['kitman.test', ...PackageRegistryHosts, 'github.com'].join(','))
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(
      'in srt, gives a pipeline check its own daemon behind a tunnel, never the host’s socket, under the check’s allowlist',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
          const fake = fakeDaemon()

          // Keeps srt's settings and the tunnel it was given, then runs the check alone: sh -c <tunnel> sh <check>.
          yield* fs.writeFileString(
            `${dir}/srt`,
            `cat "$2" > ${dir}/settings.json; shift 3; printf %s "$3" > ${dir}/tunnel.sh; exec sh -c "$5"\n`
          )

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: fake.docker,
            sandbox: {
              backend: 'srt',
              srtCommand: ['sh', `${dir}/srt`],
              apiUrl: 'https://kitman.test',
              runner,
              hosts: ['deb.debian.org']
            }
          })({
            ...work(host.origin, host.revision),
            checks: [pipelineCheck],
            hosts: ['evil.example'],
            blockedHosts: [{ host: 'evil.example', level: 'workspace' }]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'passed', outputTail: 'tcp://127.0.0.1:2375' }
          ])

          // The tunnel is the half-close relay's encoder, to its decoder on the Runner's loopback, never the daemon itself.
          const relayPort = /half-close-relay\.ts' 2375 "\$HTTP_PROXY" (\d+)/.exec(
            yield* fs.readFileString(`${dir}/tunnel.sh`)
          )?.[1]

          expect(relayPort).toBeDefined()

          const settings = yield* Effect.flatMap(fs.readFileString(`${dir}/settings.json`), decodeJsonString)

          expect(settings).toMatchObject({
            network: {
              allowedDomains: expect.arrayContaining([`127.0.0.1:${relayPort}`]),
              deniedDomains: ['evil.example']
            },
            filesystem: { denyRead: expect.arrayContaining(['~', rootDir, runner.kitmanConfigDir]) }
          })
          expect(settings).not.toMatchObject({
            network: { allowedDomains: expect.arrayContaining(['127.0.0.1:23751']) }
          })
          expect(settings).not.toMatchObject({ network: { allowUnixSockets: expect.anything() } })
          expect(fake.started).toEqual([
            {
              id: 'verification-1',
              network: {
                hosts: ['kitman.test', ...PackageRegistryHosts, 'github.com', 'deb.debian.org'],
                blockedHosts: ['evil.example']
              }
            }
          ])
          expect(fake.stopped).toEqual(['verification-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'in srt, opens the Postgres tunnel and then the Docker one, and runs a pipeline check needing both inside them',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* withManifest(postgresFor([pipelineCheck.name]))
          const { rootDir, runner } = yield* runnerState
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
          const fake = fakeDaemon()
          // The fake srt shares the host's loopback, where the relay really listens.
          const dockerPort = yield* freePort

          const postgres: StartCheckPostgres = () =>
            Effect.succeed({ container: 'pg-1', hostPort: 15_433, user: 'kitman', password: 'pw' })

          // Stands in for socat: a listener records what it forwards, and each service answers as it is up.
          yield* fs.makeDirectory(`${dir}/bin`)
          yield* fs.writeFileString(
            `${dir}/bin/socat`,
            [
              '[ "$1" = -t ] && shift 2',
              'case "$1" in',
              `  TCP-LISTEN:*) printf '%s %s\\n' "\${1%%,*}" "$2" >> ${dir}/listeners; exec sleep 60 ;;`,
              `  -) case "$2" in *:5432) printf N ;; *:${dockerPort}) printf 'HTTP/1.0 200 OK\\r\\n\\r\\nOK' ;; esac ;;`,
              'esac'
            ].join('\n')
          )
          yield* runCommand('chmod', ['+x', `${dir}/bin/socat`])
          // Runs what it is given, tunnels and all, as srt would: sh -c <tunnel> sh <inner>.
          yield* fs.writeFileString(
            `${dir}/srt`,
            `shift 3; export HTTP_PROXY=http://127.0.0.1:1 PATH="${dir}/bin:$PATH"; exec "$@"\n`
          )

          const outcome = yield* verificationExecutor({
            rootDir,
            resolveChecks: givenChecks,
            known: () => Effect.succeed([]),
            postgres,
            docker: fake.docker,
            sandbox: {
              backend: 'srt',
              srtCommand: ['sh', `${dir}/srt`],
              apiUrl: 'https://kitman.test',
              runner,
              dockerPort
            }
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                ...pipelineCheck,
                command: `printf "%s|%s|" "$POSTGRES_URL" "$DOCKER_HOST"; socat - TCP:127.0.0.1:5432; socat - TCP:127.0.0.1:${dockerPort} | tail -c 2`
              }
            ]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            {
              status: 'passed',
              outputTail: `postgres://kitman:pw@127.0.0.1:5432/kitman|tcp://127.0.0.1:${dockerPort}|NOK`
            }
          ])

          const listener = (port: number, hostPort: number) =>
            `TCP-LISTEN:${port} PROXY:127.0.0.1:127.0.0.1:${hostPort},proxyport=1`

          // The first Postgres tunnel is the check of its reach before any check runs; the Docker one is the relay's.
          expect((yield* fs.readFileString(`${dir}/listeners`)).trim().split('\n')).toEqual([
            listener(5432, 15_433),
            listener(5432, 15_433)
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('in docker, puts a pipeline check’s daemon on the check’s network, where it reaches it by name', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState
        const fake = fakeDaemon()
        const joined: string[] = []
        const execs: Array<Readonly<Record<string, string>>> = []
        const mounts: Array<ContainerRun['mounts']> = []

        const containers: ContainerRunner = {
          cpuTime: () => Effect.undefined,
          createInternalNetwork: () => Effect.void,
          run: run => Effect.sync(() => void (run.name.startsWith('kitman-agent-') && mounts.push(run.mounts))),
          exec: exec =>
            Effect.sync(() => (execs.push(exec.env), { exitCode: 0, output: exec.env['DOCKER_HOST'] ?? '' })),
          connect: input =>
            Effect.sync(() => void joined.push(`${input.container}@${input.network} as ${input.alias}`)),
          disconnect: () => Effect.void,
          removeLabelled: () => Effect.void
        }

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          docker: fake.docker,
          sandbox: {
            backend: 'docker',
            docker: { containers, image: 'kitman/agent@sha256:abc' },
            runnerId: 'runner-1',
            apiUrl: 'https://kitman.test',
            runner
          }
        })({ ...work(host.origin, host.revision), checks: [pipelineCheck] })

        expect(outcome.evidence?.head.checks).toMatchObject([
          { status: 'passed', outputTail: 'tcp://kitman-docker:2375' }
        ])
        expect(joined).toContain('dind-1@kitman-agent-net-verification-1 as kitman-docker')
        expect(execs[0]).toMatchObject({ NO_PROXY: 'localhost,127.0.0.1,kitman-docker' })
        // The check's container mounts no Docker socket of the host's.
        expect(encodeUnknownJsonStringSync(mounts)).not.toContain('docker.sock')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'in real srt, a pipeline check reaches its own daemon, and neither the host’s Docker socket nor the Runner’s files',
      ctx =>
        Effect.gen(function* () {
          const probed = yield* probeSandboxHost(yield* commandHostProbe)

          if (!probed.backends.includes('srt')) return ctx.skip()
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState

          // Stands in for the daemon's API on the Runner's loopback: it answers each request as `_ping` does.
          const daemon = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.listen({
                hostname: '127.0.0.1',
                port: 0,
                socket: { data: socket => void socket.end('HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nOK') }
              })
            ),
            server => Effect.sync(() => server.stop(true))
          )

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: () => Effect.succeed({ container: 'dind', hostPort: daemon.port, proxy: 'http://10.0.0.2:3128' }),
            sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                ...pipelineCheck,
                command: [
                  'socat -u OPEN:/dev/null UNIX-CONNECT:/var/run/docker.sock 2>/dev/null && echo host-socket',
                  `cat ${runner.authStore} 2>/dev/null`,
                  `(printf 'GET /_ping HTTP/1.0\\r\\n\\r\\n'; sleep 1) | socat - TCP:127.0.0.1:2375 | tail -c 2`
                ].join('; ')
              }
            ]
          })

          const [check] = outcome.evidence?.head.checks ?? []

          expect(check).toMatchObject({ status: 'passed' })
          expect(check?.outputTail).toBe('OK')
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      120_000
    )

    it.live(
      'in real srt, a pipeline check gets what its daemon sends after the check has stopped sending, as an attached job’s output',
      ctx =>
        Effect.gen(function* () {
          const probed = yield* probeSandboxHost(yield* commandHostProbe)

          if (!probed.backends.includes('srt')) return ctx.skip()
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState

          // Stands in for the daemon's API: `docker start --attach` gets its job's output a second after it has sent
          // the job's stdin and closed its side.
          const hostPort = yield* portOf(yield* lateDockerDaemon)

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: () => Effect.succeed({ container: 'dind', hostPort, proxy: 'http://10.0.0.2:3128' }),
            sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, host.revision),
            checks: [{ ...pipelineCheck, command: 'printf job | socat -t 30 - TCP:127.0.0.1:2375' }]
          })

          const [check] = outcome.evidence?.head.checks ?? []

          expect(check).toMatchObject({ status: 'passed', outputTail: 'output of job' })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      120_000
    )

    it.live(
      'in real srt, a pipeline check gets a job’s attached output from its own rootless daemon, as gitlab-ci-local does',
      ctx =>
        Effect.gen(function* () {
          if (checkDaemonImage === undefined || checkRegistryImage === undefined) return ctx.skip()

          if (!(yield* probeSandboxHost(yield* commandHostProbe)).backends.includes('srt')) return ctx.skip()
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            docker: dockerCheckDaemon({
              runnerId: 'test-runner',
              replicaId: 'test-replica',
              image: checkDaemonImage,
              registryImage: checkRegistryImage
            }),
            sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                ...pipelineCheck,
                // gitlab-ci-local creates each job's container, then starts it attached with the job's script on stdin.
                command: [
                  'set -e',
                  'docker pull --quiet alpine:3 >/dev/null',
                  'job=$(docker create --interactive alpine:3 sh)',
                  `printf 'sleep 2; echo "output of job"\\n' | docker start --attach --interactive "$job"`,
                  'job=$(docker create alpine:3 sh -c \'sleep 2; echo "output of attached job"\')',
                  'docker start --attach "$job"'
                ].join('\n')
              }
            ]
          })

          const [check] = outcome.evidence?.head.checks ?? []

          expect({ outcome: outcome.status, failureSummary: outcome.failureSummary, check }).toMatchObject({
            check: { status: 'passed', outputTail: expect.stringMatching(/output of job\noutput of attached job\s*$/) }
          })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      1_200_000
    )

    it.effect('runs no checks without srt or docker, and says why', () =>
      Effect.gen(function* () {
        const host = yield* forge
        const { rootDir, runner } = yield* runnerState

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.die('no evidence is asked for'),
          sandbox: { backend: undefined, apiUrl: 'https://kitman.test', runner }
        })(work(host.origin, host.revision))

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary: 'A shared Runner runs verifications only in `srt` or `docker`.',
          hostCause: 'sandbox'
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'in real srt, a check cannot read the Runner’s auth store, and runs and writes in its checkout',
      ctx =>
        Effect.gen(function* () {
          const probed = yield* probeSandboxHost(yield* commandHostProbe)

          if (!probed.backends.includes('srt')) return ctx.skip()
          const host = yield* forge
          const { rootDir, runner } = yield* runnerState
          const main = (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim()

          const outcome = yield* verificationExecutor({
            rootDir,
            known: () => Effect.succeed([]),
            sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, main),
            checks: [
              { name: 'steal', command: `cat ${runner.authStore}` },
              { name: 'build', command: 'sh build.sh' }
            ]
          })

          const [steal, build] = outcome.evidence?.head.checks ?? []

          expect(steal?.status).toBe('failed')
          expect(steal?.outputTail).not.toContain('runner-secret')
          expect(build).toMatchObject({ status: 'passed', outputTail: 'built\n' })
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      120_000
    )

    it.live(
      'in real srt, a check reaches the Runner’s loopback Postgres port through srt’s proxy',
      ctx =>
        Effect.gen(function* () {
          const probed = yield* probeSandboxHost(yield* commandHostProbe)

          if (!probed.backends.includes('srt')) return ctx.skip()
          const host = yield* withManifest(postgresFor(['reach']))
          const { rootDir, runner } = yield* runnerState

          // Stands in for the Postgres docker would publish on loopback: it refuses SSL, as Postgres does, and echoes.
          const echo = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.listen({
                hostname: '127.0.0.1',
                port: 0,
                socket: {
                  data: (socket, data) => void socket.write(data.length === 8 && data[3] === 8 ? 'N' : data)
                }
              })
            ),
            server => Effect.sync(() => server.stop(true))
          )

          const outcome = yield* verificationExecutor({
            rootDir,
            resolveChecks: givenChecks,
            known: () => Effect.succeed([]),
            postgres: () => Effect.succeed({ container: 'pg', hostPort: echo.port, user: 'kitman', password: 'pw' }),
            sandbox: { backend: 'srt', apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, host.revision),
            checks: [{ name: 'reach', command: '(printf ping; sleep 1) | socat - TCP:127.0.0.1:5432' }]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'ping' }])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
      120_000
    )
  })

  it.effect('keeps the Runner user’s git config from a check, which would send its fetches over SSH', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const config = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-gitconfig-' })}/config`
      const main = (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim()

      yield* fs.writeFileString(config, '[url "ssh://git@github.com/"]\n\tinsteadOf = https://github.com/\n')
      vi.stubEnv('GIT_CONFIG_GLOBAL', config)

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, main),
        checks: [{ name: 'url', command: 'git ls-remote --get-url https://github.com/owner/name.git' }]
      })

      expect(outcome.evidence?.head.checks).toMatchObject([
        { status: 'passed', outputTail: 'https://github.com/owner/name.git\n' }
      ])
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('on a personal Runner runs checks on its host, as its owner', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const outside = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-owner-' })}/notes.txt`
      const main = (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim()

      yield* fs.writeFileString(outside, 'owner')

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(host.origin, main),
        checks: [{ name: 'read', command: `cat ${outside} && touch ${outside}.touched` }]
      })

      expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed', outputTail: 'owner' }])
      expect(yield* fs.exists(`${outside}.touched`)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

/** Kitman's side of a check's uploads, and the storage they go to: every file is kept but those named in `refuse`. */
const runFileCapability = (refuse: readonly string[] = []) => {
  const created: Parameters<CheckRunFiles['createRunFile']>[0][] = []
  const stored = new Map<string, string>()

  const record = (id: string): RunFileRecord => {
    const file = created.find((_, index) => `file-${index + 1}` === id)

    return {
      id,
      runId: 'run-1',
      step: file?.step ?? '',
      name: file?.name ?? '',
      contentType: file?.contentType ?? '',
      kind: 'other',
      byteSize: file?.byteSize ?? 0,
      sha256: file?.sha256 ?? '',
      status: 'uploading'
    }
  }

  const runFiles: CheckRunFiles = {
    createRunFile: input =>
      refuse.includes(input.name)
        ? Effect.fail(new RunFileRefused({ reason: 'quota', limit: 10, actual: 11 }))
        : Effect.sync(() => {
            created.push(input)
            const id = `file-${created.length}`

            return {
              file: record(id),
              upload: { kind: 'single', url: `https://storage.test/${id}`, expiresAt: '2999-01-01T00:00:00.000Z' }
            }
          }),
    runFileParts: () => Effect.die('a check file is uploaded in one part'),
    completeRunFile: ({ fileId }) => Effect.succeed({ ...record(fileId), status: 'available' })
  }

  const storage = HttpClient.make(request =>
    Effect.gen(function* () {
      const uploaded = Predicate.isTagged(request.body, 'Uint8Array') ? request.body.body : new Uint8Array()

      const content =
        sniffCompression(uploaded) === 'zstd'
          ? yield* Stream.mkUint8Array(makeCompression().zstd.decompressStream(Stream.make(uploaded))).pipe(
              Effect.orDie
            )
          : uploaded

      stored.set(request.url.split('/').at(-1) ?? '', new TextDecoder().decode(content))

      return HttpClientResponse.fromWeb(request, new Response(null, { headers: { etag: '"etag"' } }))
    })
  )

  /** What storage holds for the file Kitman slotted under `name`, decompressed. */
  const body = (name: string) => stored.get(`file-${created.findIndex(file => file.name === name) + 1}`)

  return { runFiles, created, body, storage }
}

/** The PATH this process started with, which stand-in tools go before. */
const inheritedPath = await Effect.runPromise(
  Effect.map(Config.option(Config.String('PATH')), path => Option.getOrElse(path, () => ''))
)

describe("the base branch's Repository Profile", () => {
  const config = (body: string) =>
    `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${body})\n`

  /** A bare origin whose `main` and `feature` each hold their own files. */
  const configured = (files: { readonly main: Record<string, string>; readonly feature: Record<string, string> }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* forge
      const clone = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-profile-' })
      const git = (...args: string[]) => runCommand('git', ['-C', clone, ...args])

      yield* runCommand('git', ['clone', host.origin, clone])

      for (const branch of ['main', 'feature'] as const) {
        yield* git('checkout', branch)

        for (const [name, content] of Object.entries(files[branch])) {
          yield* fs.makeDirectory(path.dirname(`${clone}/${name}`), { recursive: true })
          yield* fs.writeFileString(`${clone}/${name}`, content)
        }

        yield* git('add', '--all')
        yield* git(
          '-c',
          'user.name=Kitman',
          '-c',
          'user.email=kitman@example.test',
          'commit',
          '--allow-empty',
          '-m',
          'config'
        )
        yield* git('push', 'origin', branch)
      }

      return { origin: host.origin, revision: (yield* git('rev-parse', 'feature')).trim() }
    })

  /** Read at the head of the default branch, whose commit the Runner names in full. */
  const readAtMain = { branch: 'main', revision: expect.stringMatching(/^[0-9a-f]{40}$/u) }

  /** Stands in for Kitman, selecting every check it is given, and records the Profile it was given. */
  const selectingAll = (secrets?: Omit<Extract<ResolvedChecks, { readonly checks: unknown }>, 'checks'>) => {
    const given: (ProfileChecks | undefined)[] = []

    const resolveChecks = (work: VerificationWorkUnit, profile: ProfileChecks | undefined) =>
      Effect.sync((): ResolvedChecks => {
        given.push(profile)

        return { checks: profile?.file === undefined ? work.checks : profile.checks, ...secrets }
      })

    return { resolveChecks, given }
  }

  it.live('names the base branch and the commit it read the Profile at', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* configured({
        main: { 'kitman.config.ts': config("{ checks: { greet: 'printf main' } }") },
        feature: { 'kitman.config.ts': config("{ checks: { greet: 'printf feature' } }") }
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const kitman = selectingAll()

      yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: kitman.resolveChecks
      })({ ...work(host.origin, host.revision), baseline: 'origin/feature' })

      expect(kitman.given).toEqual([
        {
          file: 'kitman.config.ts',
          checks: [{ name: 'greet', command: 'printf feature' }],
          branch: 'feature',
          revision: host.revision
        }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("runs the base branch's command for a check whose command the branch changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* configured({
        main: { 'kitman.config.ts': config("{ checks: { greet: 'printf base' } }") },
        feature: { 'kitman.config.ts': config("{ checks: { greet: 'printf head' } }") }
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const kitman = selectingAll()

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: kitman.resolveChecks
      })({ ...work(host.origin, host.revision), checks: [] })

      expect(kitman.given).toEqual([
        { file: 'kitman.config.ts', checks: [{ name: 'greet', command: 'printf base' }], ...readAtMain }
      ])
      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'greet', command: 'printf base', status: 'passed', outputTail: 'base' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("fails with its evaluation error, running no check, when the base branch's file does not evaluate", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* configured({
        main: { 'kitman.config.ts': config("{ checks: { greet: 'printf base' }, gate: 'open' }") },
        feature: { 'kitman.config.ts': config("{ checks: { greet: 'printf head' } }") }
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no check runs'),
        resolveChecks: () => Effect.die('nothing is selected from a file that does not evaluate')
      })(work(host.origin, host.revision))

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toBe(
        'kitman.config.ts does not evaluate to a Repository Profile: gate: is not a key Kitman knows'
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'tells Kitman the base branch declares no checks when it has no kitman.config.ts, though the branch adds one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        const host = yield* configured({
          main: {},
          feature: { 'kitman.config.ts': config("{ checks: { greet: 'printf head' } }") }
        })

        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const kitman = selectingAll()

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          resolveChecks: kitman.resolveChecks
        })({ ...work(host.origin, host.revision), checks: [{ name: 'approved', command: 'printf approved' }] })

        expect(kitman.given).toEqual([{ checks: [], ...readAtMain }])
        expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'approved', outputTail: 'approved' }])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  /** Stand-ins for a stack's tools, first on PATH, each a shell script. */
  const tools = (scripts: Record<string, string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-tools-' })

      for (const [tool, script] of Object.entries(scripts)) {
        yield* fs.writeFileString(`${bin}/${tool}`, `#!/bin/sh\n${script}\n`)
        yield* fs.chmod(`${bin}/${tool}`, 0o755)
      }

      vi.stubEnv('PATH', `${bin}:${inheritedPath}`)
    })

  it.live("runs a Go repository's justfile test recipe as its test check, without a kitman.config.ts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* tools({
        just: `if [ "$1" = --justfile ]; then echo '{"aliases":{},"recipes":{"test":{"name":"test"},"build":{"name":"build"}}}'; else test -f downloaded && printf "just $1"; fi`,
        go: 'echo "$@" > downloaded'
      })

      const host = yield* configured({
        main: { 'go.mod': 'module demo\n', justfile: 'test:\n\tgo test ./...\n' },
        feature: { 'go.mod': 'module demo\n' }
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const kitman = selectingAll()

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: kitman.resolveChecks
      })({ ...work(host.origin, host.revision), checks: [] })

      expect(kitman.given).toEqual([
        { file: 'justfile', checks: [{ name: 'test', command: 'just test' }], conventional: true, ...readAtMain }
      ])
      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'test', command: 'just test', status: 'passed', outputTail: 'just test' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('installs a Python repository with uv sync --frozen and runs its mise test task', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* tools({
        mise: 'printf "mise $* after uv $(cat synced)"',
        uv: 'printf "$*" > synced'
      })

      const host = yield* configured({
        main: {
          'pyproject.toml': '[project]\nname = "demo"\n',
          'uv.lock': '',
          'mise.toml': '[tasks.test]\nrun = "pytest"\n'
        },
        feature: { 'uv.lock': '' }
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const kitman = selectingAll()

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: kitman.resolveChecks
      })({ ...work(host.origin, host.revision), checks: [] })

      expect(kitman.given).toEqual([
        { file: 'mise.toml', checks: [{ name: 'test', command: 'mise run test' }], conventional: true, ...readAtMain }
      ])
      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'test', status: 'passed', outputTail: 'mise run test after uv sync --frozen' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('runs cargo fetch --locked as setup in a Rust repository with only a Cargo.lock', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* tools({ cargo: 'printf "$*" > fetched' })

      const host = yield* configured({
        main: { 'Cargo.toml': '[package]\nname = "demo"\n', 'Cargo.lock': '' },
        feature: { 'Cargo.lock': '' }
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const kitman = selectingAll()

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: kitman.resolveChecks
      })({ ...work(host.origin, host.revision), checks: [{ name: 'approved', command: 'cat fetched' }] })

      expect(kitman.given).toEqual([{ checks: [], ...readAtMain }])
      expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'approved', outputTail: 'fetch --locked' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("installs the head from its own lockfiles, not the base branch's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* tools({ cargo: 'printf cargo > installed', uv: 'printf uv > installed' })

      const host = yield* configured({
        main: { 'Cargo.lock': '' },
        feature: { 'uv.lock': '' }
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: selectingAll().resolveChecks
      })({ ...work(host.origin, host.revision), checks: [{ name: 'installed', command: 'cat installed' }] })

      expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'installed', outputTail: 'uv' }])
      expect(outcome.evidence?.baseline?.checks).toMatchObject([{ name: 'installed', outputTail: 'cargo' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("runs the base branch's conventional setup task in place of any install", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* tools({ cargo: 'exit 1', make: 'test "$1" = setup && printf made > prepared' })

      const host = yield* configured({
        main: { 'Cargo.lock': '', Makefile: 'setup:\n\tprintf made > prepared\n' },
        feature: { 'Cargo.lock': '', Makefile: 'setup:\n\tprintf made > prepared\n' }
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const kitman = selectingAll()

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: kitman.resolveChecks
      })({ ...work(host.origin, host.revision), checks: [{ name: 'approved', command: 'cat prepared' }] })

      // Conventional tasks without a check still say where they were read.
      expect(kitman.given).toEqual([{ checks: [], ...readAtMain }])

      expect(outcome).toMatchObject({ evidence: { head: { checks: [{ name: 'approved', outputTail: 'made' }] } } })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails, running no check, when Kitman refuses the checks a verify names', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* configured({
        main: { 'kitman.config.ts': config("{ checks: { greet: 'printf base' } }") },
        feature: {}
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no check runs'),
        resolveChecks: () => Effect.succeed({ refused: 'Not a check of this repository: lint' })
      })(work(host.origin, host.revision))

      expect(outcome).toEqual({ status: 'failed', failureSummary: 'Not a check of this repository: lint' })

      const withoutChecks = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no check runs'),
        resolveChecks: () => Effect.succeed({ refused: 'No checks', failureClass: 'NoChecks' })
      })(work(host.origin, host.revision))

      expect(withoutChecks).toEqual({ status: 'failed', failureSummary: 'No checks', failureClass: 'NoChecks' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives a check in srt the references of the Secrets it names, which only its proxy swaps for values', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const tokenCheck = config(
        "{ checks: { token: { command: 'printf %s \"$API_TOKEN\"', secrets: ['API_TOKEN'] } } }"
      )

      const host = yield* configured({ main: { 'kitman.config.ts': tokenCheck }, feature: {} })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const srt = yield* recordingSrtStep(rootDir)

      const kitman = selectingAll({
        secretValues: { API_TOKEN: 'sekrit-value-123' },
        secretDestinations: { API_TOKEN: apiTokenAt }
      })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        sandbox: srt.sandbox,
        resolveChecks: kitman.resolveChecks
      })(work(host.origin, host.revision))

      expect(kitman.given[0]?.checks).toEqual([
        { name: 'token', command: 'printf %s "$API_TOKEN"', secrets: ['API_TOKEN'] }
      ])
      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'token', status: 'passed', outputTail: 'secret://team/API_TOKEN' }
      ])
      expect(yield* srt.registry).toEqual({
        'secret://team/API_TOKEN': { value: 'sekrit-value-123', hosts: ['api.example.test'] }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each(['host', 'srt'] as const)('refuses a check a Claude subscription as a Secret on %s', backend =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const tokenCheck = config("{ checks: { token: { command: 'echo ran', secrets: ['CLAUDE_CODE_OAUTH_TOKEN'] } } }")

      const host = yield* configured({ main: { 'kitman.config.ts': tokenCheck }, feature: {} })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const srt = yield* recordingSrtStep(rootDir)

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        ...(backend === 'srt' ? { sandbox: srt.sandbox } : undefined),
        resolveChecks: selectingAll({
          secretValues: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-planted' },
          secretDestinations: { CLAUDE_CODE_OAUTH_TOKEN: apiTokenAt }
        }).resolveChecks
      })(work(host.origin, host.revision))

      const [check] = outcome.evidence?.head.checks ?? []

      expect(check).toMatchObject({ name: 'token', status: 'failed' })
      expect(check?.outputTail).toContain('CLAUDE_CODE_OAUTH_TOKEN is a Claude subscription login')
      expect(check?.outputTail).not.toContain('ran\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('redacts the values of the Secrets a check holds on a Runner with no sandbox from what it reports', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const leaks = [
        'printf %s "$API_TOKEN"',
        `printf '<testsuite><testcase classname="a.test.ts" name="sends %s"><failure/></testcase></testsuite>' "$API_TOKEN" > "$KITMAN_RUN_FILES_DIR/junit.xml"`,
        'exit 1'
      ].join('; ')

      const tokenCheck = config(`{ checks: { token: { command: \`${leaks}\`, secrets: ['API_TOKEN'] } } }`)
      const host = yield* configured({ main: { 'kitman.config.ts': tokenCheck }, feature: {} })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const kitman = selectingAll({
        secretValues: { API_TOKEN: 'sekrit-value-123' },
        secretDestinations: { API_TOKEN: apiTokenAt }
      })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: kitman.resolveChecks
      })(work(host.origin, host.revision))

      const [check] = outcome.evidence?.head.checks ?? []

      expect(check).toMatchObject({ name: 'token', status: 'failed' })
      expect(check?.tests?.failedTests).toHaveLength(1)
      expect([check?.outputTail, ...(check?.tests?.failedTests ?? [])].join('\n')).not.toContain('sekrit-value-123')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails, naming kitman.config.ts, a check Kitman cannot carry', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const badSecret = config("{ checks: { lint: { command: 'true', secrets: ['lint-token'] } } }")
      const host = yield* configured({ main: { 'kitman.config.ts': badSecret }, feature: {} })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no check runs'),
        resolveChecks: () => Effect.die('nothing is selected from a Profile Kitman cannot carry')
      })(work(host.origin, host.revision))

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toMatch(
        /^kitman\.config\.ts does not evaluate to a Repository Profile: checks\["lint"\]: /u
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("reads the default branch's Profile once the Run's base branch has gone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* configured({
        main: { 'kitman.config.ts': config("{ checks: { greet: 'printf main' } }") },
        feature: {}
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const kitman = selectingAll()

      yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: kitman.resolveChecks
      })({ ...work(host.origin, host.revision), baseline: 'origin/release/gone' })

      expect(kitman.given).toEqual([
        { file: 'kitman.config.ts', checks: [{ name: 'greet', command: 'printf main' }], ...readAtMain }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails a check whose Secret Kitman did not deliver, before it starts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const tokenCheck = config("{ checks: { token: { command: 'printf ran', secrets: ['API_TOKEN'] } } }")
      const host = yield* configured({ main: { 'kitman.config.ts': tokenCheck }, feature: {} })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: selectingAll().resolveChecks
      })(work(host.origin, host.revision))

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'token', status: 'failed', outputTail: expect.stringContaining('API_TOKEN') }
      ])
      expect(outcome.evidence?.head.checks[0]?.outputTail).not.toContain('ran')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("runs a command Step with the base branch's command of its name, and none the Profile does not give", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* configured({
        main: { 'kitman.config.ts': config("{ commands: { changelog: 'printf base' } }") },
        feature: { 'kitman.config.ts': config("{ commands: { changelog: 'printf head', other: 'printf head' } }") }
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-replica-' })
      const executor = verificationExecutor({ rootDir, known: () => Effect.die('a command looks up no evidence') })

      const commanding = (id: string, run: string) =>
        executor({ ...work(host.origin, host.revision), id, checks: [], command: { run } })

      expect((yield* commanding('verification-1', 'changelog')).evidence?.commanded).toMatchObject({
        status: 'exited',
        outputTail: 'base'
      })
      expect((yield* commanding('verification-2', 'other')).evidence?.commanded).toEqual({ status: 'missing' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('runs the command line of a build with platforms, in its directory, for a command Step naming build', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* configured({
        main: {
          'kitman.config.ts': config(
            "{ commands: { build: { command: 'printf \"built %s in $(basename \"$(pwd)\")\"', directory: 'ops', platforms: ['linux/amd64', 'linux/arm64'], emulate: true } } }"
          ),
          'ops/README.md': 'ops\n'
        },
        feature: {}
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('a command looks up no evidence')
      })({ ...work(host.origin, 'origin/main'), checks: [], command: { run: 'build', args: ['v1.0.0'] } })

      expect(outcome.evidence?.commanded).toMatchObject({
        status: 'exited',
        exitCode: 0,
        outputTail: 'built v1.0.0 in ops'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("fails a command Step with its evaluation error when the base branch's file does not evaluate", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* configured({
        main: { 'kitman.config.ts': config("{ commands: { start: 'bun dev' } }") },
        feature: {}
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('a command looks up no evidence')
      })({
        ...work(host.origin, host.revision),
        checks: [],
        command: { run: 'changelog' }
      })

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toMatch(
        /^kitman\.config\.ts does not evaluate to a Repository Profile: commands\.start/u
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("deploys a tag with the base branch's deploy command in its directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const deployCommand = config(
        '{ commands: { deploy: { command: \'printf "kitman-deploy: deployed %s from $(basename "$(pwd)")\\n"\', directory: \'ops\' } } }'
      )

      const host = yield* configured({
        main: { 'kitman.config.ts': deployCommand, 'ops/README.md': 'ops\n' },
        feature: {}
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('a deploy looks up no evidence'),
        runsDeployScripts: true
      })({ ...work(host.origin, 'origin/main'), checks: [], deploy: { tag: 'v1.0.0', runsScript: true } })

      expect(outcome.evidence?.deployed).toEqual({ status: 'deployed', exitCode: 0, detail: 'v1.0.0 from ops' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives a Postgres to the checks its sandbox.services name, and to no other', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const printsUrl = 'printf %s "$POSTGRES_URL"'

      const host = yield* configured({
        main: {
          'kitman.config.ts': config(
            `{ checks: { db: '${printsUrl}', lint: '${printsUrl}' }, sandbox: { services: [{ kind: 'postgres', checks: ['db'] }] } }`
          )
        },
        feature: {}
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const started: string[] = []

      const postgres: StartCheckPostgres = id =>
        Effect.sync(() => {
          started.push(id)

          return { container: `pg-${id}`, hostPort: 15_432 + started.length, user: 'kitman', password: 'pw' }
        })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        postgres,
        resolveChecks: selectingAll().resolveChecks
      })(work(host.origin, host.revision))

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'db', outputTail: 'postgres://kitman:pw@127.0.0.1:15433/kitman' },
        { name: 'lint', outputTail: '' }
      ])
      expect(started).toEqual(['verification-1', 'verification-1-baseline'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails when the base branch gives its checks a Postgres and this Runner cannot start one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* configured({
        main: {
          'kitman.config.ts': config(
            "{ checks: { db: 'true' }, sandbox: { services: [{ kind: 'postgres', checks: ['db'] }] } }"
          )
        },
        feature: {}
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: selectingAll().resolveChecks
      })(work(host.origin, host.revision))

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: 'kitman.config.ts gives checks a Postgres, and this Runner cannot start one.',
        failureClass: 'ServicesUnavailable'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('rechecks a flaky pipeline check without starting Postgres when sandbox.services does not name it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const marker = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-profile-pipeline-' })

      const pipelineCommand = [
        'test -z "$POSTGRES_URL" || exit 2',
        `if test -f feature.txt && ! test -f '${marker}/flaked'; then`,
        `touch '${marker}/flaked'`,
        "echo ' FAIL  |@kitman/application| src/host-effect.contract.test.ts > a backport starts its own'",
        'exit 1',
        'fi',
        'echo ok'
      ].join('\n')

      const host = yield* configured({
        main: {
          'kitman.config.ts': config(
            "{ checks: { db: 'true' }, sandbox: { services: [{ kind: 'postgres', checks: ['db'] }] } }"
          )
        },
        feature: {}
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const startedPostgres: string[] = []
      const startedDaemons: string[] = []

      const postgres: StartCheckPostgres = id =>
        Effect.sync(() => {
          startedPostgres.push(id)

          return { container: `pg-${id}`, hostPort: 15_432 + startedPostgres.length, user: 'kitman', password: 'pw' }
        })

      const docker: StartCheckDocker = input =>
        Effect.sync(() => {
          startedDaemons.push(input.id)

          return {
            container: `dind-${input.id}`,
            hostPort: 23_750 + startedDaemons.length,
            proxy: 'http://10.0.0.2:3128'
          }
        })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        postgres,
        docker,
        resolveChecks: (_work, profile) =>
          Effect.succeed({
            checks: [...(profile?.checks ?? []), { name: 'platform-quality', command: pipelineCommand, pipeline: true }]
          })
      })(work(host.origin, host.revision))

      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'db', status: 'passed' },
        {
          name: 'platform-quality',
          status: 'passed',
          tests: {
            environmentFailure: {
              failedTests: ['src/host-effect.contract.test.ts > a backport starts its own']
            },
            environmentJudged: true
          }
        }
      ])
      expect(startedDaemons).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-2'])
      expect(startedPostgres).toEqual(['verification-1', 'verification-1-baseline'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

/** An npm registry with one package, `counted`, that records each tarball it serves. */
const packageRegistry = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-registry-' })
  const manifest = { name: 'counted', version: '1.0.0', main: 'index.js' }

  yield* fs.makeDirectory(`${dir}/package`)
  yield* fs.writeFileString(`${dir}/package/package.json`, encodeJsonStringSync(manifest))
  yield* fs.writeFileString(`${dir}/package/index.js`, 'original\n')
  yield* runCommand('tar', ['-czf', `${dir}/counted.tgz`, '-C', dir, 'package'])

  const tarball = yield* fs.readFile(`${dir}/counted.tgz`)
  const integrity = `sha512-${new Bun.CryptoHasher('sha512').update(tarball).digest('base64')}`
  let downloads = 0

  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: request => {
          const url = new URL(request.url)

          if (url.pathname.endsWith('.tgz')) {
            downloads += 1

            return new Response(tarball)
          }

          return Response.json({
            name: 'counted',
            'dist-tags': { latest: '1.0.0' },
            versions: { '1.0.0': { ...manifest, dist: { tarball: `${url.origin}/counted.tgz`, integrity } } }
          })
        }
      })
    ),
    running => Effect.promise(() => running.stop(true))
  )

  /** Installs `counted` from the lockfile the first install left in the fixture, as a repository's own would be. */
  const project = `${dir}/project`

  yield* fs.makeDirectory(project)
  yield* fs.writeFileString(`${project}/package.json`, '{ "name": "app", "dependencies": { "counted": "1.0.0" } }')
  yield* fs.writeFileString(`${project}/bunfig.toml`, `[install]\nregistry = "${server.url.origin}/"\n`)
  yield* runCommand('sh', [
    '-c',
    `cd "$1" && BUN_INSTALL_CACHE_DIR="$1/.cache" "$2" install --lockfile-only`,
    'sh',
    project,
    process.execPath
  ])

  return {
    install: `cp ${project}/package.json ${project}/bunfig.toml ${project}/bun.lock . && ${process.execPath} install --frozen-lockfile`,
    downloads: () => downloads
  }
})

describe("the package cache of a Verification's Workspace", () => {
  const installing = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const host = yield* forge
    const registry = yield* packageRegistry
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-cache-replica-' })
    const packageCacheDir = `${rootDir}/cache`
    const executor = verificationExecutor({ rootDir, packageCacheDir, known: () => Effect.succeed([]) })

    /** Runs `then` in a fresh checkout after an install, and gives what it printed last. */
    const run = (id: string, workspaceId: string, then: string) =>
      Effect.map(
        executor({
          ...work(host.origin, host.revision),
          id,
          runId: `run-${id}`,
          workspaceId,
          checks: [{ name: 'install', command: `${registry.install} && ${then}` }]
        }),
        outcome => {
          const [check] = outcome.evidence?.head?.checks ?? []

          return { status: check?.status, last: check?.outputTail?.trim().split('\n').at(-1) }
        }
      )

    return { fs, registry, packageCacheDir, run }
  })

  const read = 'cat node_modules/counted/index.js'

  it.effect('installs a lockfile again without a download, untouched by what another Run did to its copy', () =>
    Effect.gen(function* () {
      const { fs, registry, packageCacheDir, run } = yield* installing

      expect(yield* run('first', 'acme', `echo changed > node_modules/counted/index.js && ${read}`)).toEqual({
        status: 'passed',
        last: 'changed'
      })
      expect(registry.downloads()).toBe(1)
      expect(yield* run('second', 'acme', read)).toEqual({ status: 'passed', last: 'original' })
      expect(registry.downloads()).toBe(1)

      const cached = (yield* fs.readDirectory(`${packageCacheDir}/acme/bun`)).find(name => name.startsWith('counted@'))

      expect(yield* fs.readFileString(`${packageCacheDir}/acme/bun/${cached}/index.js`)).toBe('original\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("never installs from another Workspace's cache", () =>
    Effect.gen(function* () {
      const { fs, registry, packageCacheDir, run } = yield* installing

      expect(yield* run('ours', 'acme', read)).toEqual({ status: 'passed', last: 'original' })
      expect(yield* run('theirs', 'globex', read)).toEqual({ status: 'passed', last: 'original' })
      expect(registry.downloads()).toBe(2)
      expect((yield* fs.readDirectory(packageCacheDir)).toSorted()).toEqual(['acme', 'globex'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('takes installs of several Verifications at once', () =>
    Effect.gen(function* () {
      const { run } = yield* installing

      const all = yield* Effect.forEach(['a', 'b', 'c', 'd'], id => run(id, 'acme', read), { concurrency: 'unbounded' })

      expect(all).toEqual(all.map(() => ({ status: 'passed', last: 'original' })))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('what a check records', () => {
  const recorded = (
    checks: VerificationWorkUnit['checks'],
    options: {
      readonly refuse?: readonly string[]
      readonly baseline?: boolean
      readonly checkFiles?: number
      readonly resolvedCheckFiles?: number
    } = {}
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const main = (yield* runCommand('git', ['-C', host.origin, 'rev-parse', 'main'])).trim()
      const capability = runFileCapability(options.refuse)

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        runFiles: { client: capability.runFiles, storage: capability.storage },
        ...(options.resolvedCheckFiles === undefined
          ? undefined
          : {
              resolveChecks: (resolving: VerificationWorkUnit) =>
                Effect.succeed({ checks: resolving.checks, checkFiles: options.resolvedCheckFiles ?? 0 })
            })
      })({
        ...work(host.origin, options.baseline === true ? host.revision : main),
        checks,
        ...(options.checkFiles === undefined ? undefined : { checkFiles: options.checkFiles })
      })

      return { outcome, ...capability }
    })

  it.effect('keeps what the script leaves in KITMAN_RUN_FILES_DIR, and its full output as a log', () =>
    Effect.gen(function* () {
      const { outcome, created, body } = yield* recorded([
        {
          name: 'e2e',
          command:
            'seq 1 30000 && echo "token=hunter22secret" && printf webm > "$KITMAN_RUN_FILES_DIR/run.webm" && printf zip > "$KITMAN_RUN_FILES_DIR/trace.zip" && echo done'
        }
      ])

      expect(created.map(file => [file.name, file.contentType, file.step, file.lease.workUnitId])).toEqual([
        ['e2e.log', 'text/x-log', 'verify-head', 'verification-1'],
        ['run.webm', 'video/webm', 'verify-head', 'verification-1'],
        ['trace.zip', 'application/zip', 'verify-head', 'verification-1']
      ])
      expect(body('run.webm')).toBe('webm')
      expect(body('trace.zip')).toBe('zip')

      const log = body('e2e.log') ?? ''

      expect(log.startsWith('1\n2\n3\n')).toBe(true)
      expect(log.endsWith('30000\n[REDACTED:credential]\ndone\n')).toBe(true)
      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'e2e', status: 'passed', fileIds: ['file-1', 'file-2', 'file-3'] }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'keeps neither links nor subdirectories, and keeps all regular files in name order without a hidden cap',
    () =>
      Effect.gen(function* () {
        const { created } = yield* recorded([
          {
            name: 'many',
            command: [
              'cd "$KITMAN_RUN_FILES_DIR"',
              'ln -s /etc/hostname link.txt',
              'mkdir nested && printf x > nested/inside.txt',
              'for n in $(seq -w 1 55); do printf "$n" > "f$n.txt"; done'
            ].join(' && ')
          }
        ])

        expect(created.map(file => file.name)).toEqual([
          'many.log',
          ...Array.from({ length: 55 }, (_, index) => `f${String(index + 1).padStart(2, '0')}.txt`)
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("keeps every check's log, and only as many other files as the Run has room for", () =>
    Effect.gen(function* () {
      const { created } = yield* recorded(
        [
          { name: 'first', command: 'for n in 1 2 3; do printf "$n" > "$KITMAN_RUN_FILES_DIR/f$n.txt"; done' },
          { name: 'second', command: 'printf x > "$KITMAN_RUN_FILES_DIR/g.txt"' }
        ],
        { checkFiles: 2 }
      )

      expect(created.map(file => file.name)).toEqual(['first.log', 'f1.txt', 'f2.txt', 'second.log'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reserves room by the checks Kitman resolves, as for checks a Repository Profile declares', () =>
    Effect.gen(function* () {
      const { created } = yield* recorded(
        [
          { name: 'first', command: 'for n in 1 2 3; do printf "$n" > "$KITMAN_RUN_FILES_DIR/f$n.txt"; done' },
          { name: 'second', command: 'printf x > "$KITMAN_RUN_FILES_DIR/g.txt"' }
        ],
        { resolvedCheckFiles: 1 }
      )

      expect(created.map(file => file.name)).toEqual(['first.log', 'f1.txt', 'second.log'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('leaves a passing check passed when Kitman refuses one of its files', () =>
    Effect.gen(function* () {
      const { outcome } = yield* recorded(
        [
          {
            name: 'e2e',
            command: 'printf zip > "$KITMAN_RUN_FILES_DIR/trace.zip" && printf webm > "$KITMAN_RUN_FILES_DIR/run.webm"'
          }
        ],
        { refuse: ['trace.zip'] }
      )

      expect(outcome.status).toBe('completed')
      expect(outcome.evidence?.head.checks).toMatchObject([
        { name: 'e2e', status: 'passed', exitCode: 0, fileIds: ['file-1', 'file-2'] }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('gives a check a temp directory of its own, removed with what the check left in it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { body } = yield* recorded([{ name: 'scratch', command: 'mktemp -d && echo "$TMPDIR"' }])
      const [left = '', own = ''] = (body('scratch.log') ?? '').trim().split('\n')

      expect(own).not.toBe('')
      expect(own).not.toBe(tmpdir())
      expect(left.startsWith(`${own}/`)).toBe(true)
      expect(yield* fs.exists(own)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('names the baseline’s files apart from the head’s, so both are kept', () =>
    Effect.gen(function* () {
      const { created } = yield* recorded(
        [{ name: 'shot', command: 'printf png > "$KITMAN_RUN_FILES_DIR/after.png"' }],
        {
          baseline: true
        }
      )

      expect(created.map(file => file.name)).toEqual([
        'shot.log',
        'after.png',
        'baseline-shot.log',
        'baseline-after.png'
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect(
    'keeps JUnit XML and structured JSON check results compressed and redacted while skipping unknown binaries',
    () =>
      Effect.gen(function* () {
        const { outcome, created, body } = yield* recorded([
          {
            name: 'unit',
            command: [
              'printf \'<testsuite><testcase classname="a.test.ts" name="works"/></testsuite>\' > "$KITMAN_RUN_FILES_DIR/vitest-junit.xml"',
              'printf \'{"passed":1,"token":"token=hunter3hunter3"}\' > "$KITMAN_RUN_FILES_DIR/results.json"',
              'printf png > "$KITMAN_RUN_FILES_DIR/shot.png"',
              'printf bin > "$KITMAN_RUN_FILES_DIR/raw.bin"'
            ].join(' && ')
          }
        ])

        expect(created.map(file => file.name)).toEqual(['unit.log', 'results.json', 'shot.png', 'vitest-junit.xml'])
        expect(created.find(file => file.name === 'vitest-junit.xml')).toMatchObject({
          contentType: 'application/xml',
          encoding: 'zstd'
        })
        expect(created.find(file => file.name === 'results.json')).toMatchObject({
          contentType: 'application/json',
          encoding: 'zstd'
        })
        expect(body('vitest-junit.xml')).toContain('<testcase classname="a.test.ts" name="works"/>')
        expect(body('results.json')).toContain('[REDACTED:credential]')
        expect(outcome.evidence?.head.checks[0]?.tests?.passed).toBe(1)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('running a command', () => {
  /** An origin whose `main` holds `.kitman/changelog`, which prints each argument on a line of its own. */
  const commandForge = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-seed-' })
    const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-origin-' })
    const git = (...args: string[]) => runCommand('git', ['-C', seed, ...args])

    yield* git('init', '--initial-branch', 'main')
    yield* fs.makeDirectory(`${seed}/.kitman`)
    yield* fs.writeFileString(
      `${seed}/.kitman/changelog`,
      '#!/bin/sh\necho "count $#"\nfor arg in "$@"; do echo "arg [$arg]"; done\necho "format $FORMAT token $API_TOKEN"\necho "wrote CHANGELOG.md"\nexit 4\n'
    )
    yield* fs.chmod(`${seed}/.kitman/changelog`, 0o755)
    yield* fs.writeFileString(`${seed}/.kitman/bump`, '#!/bin/sh\necho "$1" > VERSION\nexit "${2:-0}"\n')
    yield* fs.chmod(`${seed}/.kitman/bump`, 0o755)
    yield* fs.writeFileString(
      `${seed}/.kitman/remote`,
      '#!/bin/sh\ngit ls-remote --get-url https://gitlab.com/owner/name.git\n'
    )
    yield* fs.chmod(`${seed}/.kitman/remote`, 0o755)
    yield* git('add', '--all')
    yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', 'init')
    yield* runCommand('git', ['clone', '--bare', seed, origin])

    return origin
  })

  /** A command as Kitman requests it, with the line the origin's `kitman.config.ts` declares for it, when it does. */
  type DeclaredCommand = NonNullable<VerificationWorkUnit['command']> & {
    readonly command?: string
    readonly workingDirectory?: string
  }

  /** Commits a `kitman.config.ts` to the origin's `main` that declares `command` as its command `run`. */
  const declaring = (origin: string, command: DeclaredCommand, signOff = false) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const clone = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-config-' })
      const git = (...args: string[]) => runCommand('git', ['-C', clone, ...args])

      const declared = {
        ...(command.command === undefined ? undefined : { command: command.command }),
        ...(command.workingDirectory === undefined ? undefined : { directory: command.workingDirectory })
      }

      yield* runCommand('git', ['clone', '--quiet', origin, clone])
      yield* fs.writeFileString(
        `${clone}/kitman.config.ts`,
        repositoryConfig(`{ commands: ${encodeJsonStringSync({ [command.run]: declared })}, signOff: ${signOff} }`)
      )
      yield* git('add', '--all')
      yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '--quiet', '-m', 'config')
      yield* git('push', '--quiet', 'origin', 'main')
    })

  const commanding = (
    origin: string,
    command: DeclaredCommand,
    options: {
      readonly revision?: string
      readonly sandbox?: 'srt'
      readonly srtStepCommand?: readonly [string, ...string[]]
      readonly revokedSecrets?: CommandRevocations
      readonly runsDeployScripts?: boolean
      readonly forgeAccess?: ForgeAccess
      readonly signOff?: boolean
    } = {}
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-replica-' })
      const capability = runFileCapability()
      const srt = options.sandbox === undefined ? undefined : yield* recordingSrtStep(rootDir)

      if (command.command !== undefined) yield* declaring(origin, command, options.signOff)

      const { command: _line, workingDirectory: _directory, ...requested } = command

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up'),
        runFiles: { client: capability.runFiles, storage: capability.storage },
        ...(options.runsDeployScripts === undefined ? undefined : { runsDeployScripts: options.runsDeployScripts }),
        ...(options.forgeAccess === undefined ? undefined : { forgeAccess: options.forgeAccess }),
        ...(srt === undefined
          ? undefined
          : {
              sandbox:
                options.srtStepCommand === undefined
                  ? srt.sandbox
                  : { ...srt.sandbox, srtStepCommand: options.srtStepCommand }
            }),
        ...(options.revokedSecrets === undefined
          ? undefined
          : { revokedSecrets: options.revokedSecrets, revocationEvery: '20 millis' })
      })({ ...work(origin, options.revision ?? 'origin/main'), stepKey: 'changelog', checks: [], command: requested })

      return { outcome, ...capability, srt }
    })

  /** The origin's branch head, or undefined when it has no such branch. */
  const branchHead = (origin: string, branch: string) =>
    runCommand('git', ['-C', origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).pipe(
      Effect.map(head => head.trim()),
      Effect.orElseSucceed(() => undefined)
    )

  it.live(
    'runs the declared command once with each argument whole, its env and Secrets, and keeps its redacted log',
    () =>
      Effect.gen(function* () {
        const { outcome, created, body } = yield* commanding(yield* commandForge, {
          run: 'changelog',
          command: '.kitman/changelog',
          args: ['since v1.0.0', 'a; touch pwned', '$(touch pwned)'],
          env: { FORMAT: 'md' },
          secrets: ['API_TOKEN'],
          secretValues: { API_TOKEN: 'sekrit-value-123' },
          secretDestinations: { API_TOKEN: apiTokenAt }
        })

        expect(outcome.status).toBe('completed')
        expect(outcome.evidence?.commanded).toMatchObject({
          status: 'exited',
          exitCode: 4,
          lastLine: 'wrote CHANGELOG.md',
          logFileId: 'file-1'
        })

        const tail = outcome.evidence?.commanded?.status === 'exited' ? outcome.evidence.commanded.outputTail : ''

        expect(tail).toContain('count 3\narg [since v1.0.0]\narg [a; touch pwned]\narg [$(touch pwned)]\n')
        expect(tail).toContain('format md token [REDACTED:secret]')
        expect(tail).not.toContain('sekrit-value-123')
        expect(created.map(file => [file.name, file.step])).toEqual([['changelog.log', 'changelog']])
        expect(body('changelog.log')).toContain('token [REDACTED:secret]')
        expect(body('changelog.log')).not.toContain('sekrit-value-123')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    "runs a personal Runner's deploy command with the Runner user's git config, which a deploy script clones with",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const forge = yield* commandForge
        const config = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-gitconfig-' })}/config`

        yield* fs.writeFileString(config, '[url "ssh://git@gitlab.com/"]\n\tinsteadOf = https://gitlab.com/\n')
        vi.stubEnv('GIT_CONFIG_GLOBAL', config)

        const url = (run: string, runsDeployScripts: boolean) =>
          Effect.map(commanding(forge, { run, command: '.kitman/remote' }, { runsDeployScripts }), ({ outcome }) =>
            outcome.evidence?.commanded?.status === 'exited' ? outcome.evidence.commanded.lastLine : undefined
          )

        expect(yield* url('deploy', true)).toBe('ssh://git@gitlab.com/owner/name.git')
        expect(yield* url('smoke', true)).toBe('https://gitlab.com/owner/name.git')
        expect(yield* url('deploy', false)).toBe('https://gitlab.com/owner/name.git')
      }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is missing, running nothing, when the file it runs is not in the checkout', () =>
    Effect.gen(function* () {
      const { outcome, created } = yield* commanding(yield* commandForge, {
        run: 'smoke',
        command: '.kitman/smoke --quick'
      })

      expect(outcome).toMatchObject({ status: 'completed', evidence: { commanded: { status: 'missing' } } })
      expect(created).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('only looks for the file a command that finds only runs, running nothing', () =>
    Effect.gen(function* () {
      const forge = yield* commandForge

      const found = yield* commanding(forge, { run: 'deploy', command: '.kitman/changelog', findsOnly: true })

      expect(found.outcome).toMatchObject({ status: 'completed', evidence: { deployScriptFound: true } })
      expect(found.outcome.evidence?.commanded).toBeUndefined()
      expect(found.created).toEqual([])

      const missing = yield* commanding(forge, { run: 'deploy', command: '.kitman/deploy', findsOnly: true })

      expect(missing.outcome).toMatchObject({ status: 'completed', evidence: { commanded: { status: 'missing' } } })
      expect(missing.outcome.evidence?.deployScriptFound).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails a command that does not exit within its timeout', () =>
    Effect.gen(function* () {
      const { outcome } = yield* commanding(yield* commandForge, {
        run: 'slow',
        command: 'sleep 5',
        timeoutMillis: 1000
      })

      expect(outcome).toEqual({ status: 'failed', failureSummary: 'slow did not exit within 1s' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keeps the TMPDIR a command declares or names as a Secret over the temp directory a check gets', () =>
    Effect.gen(function* () {
      const forge = yield* commandForge

      const tmpdirOf = (command: Parameters<typeof commanding>[1]) =>
        Effect.map(commanding(forge, command), ({ outcome }) =>
          outcome.evidence?.commanded?.status === 'exited' ? outcome.evidence.commanded.lastLine : undefined
        )

      expect(
        yield* tmpdirOf({ run: 'declared', command: 'printf "%s\\n" "$TMPDIR"', env: { TMPDIR: '/declared/tmp' } })
      ).toBe('/declared/tmp')

      expect(
        yield* tmpdirOf({
          run: 'secret',
          command: 'printf "%s\\n" "$TMPDIR"',
          secrets: ['TMPDIR'],
          secretValues: { TMPDIR: '/secret/tmp' },
          secretDestinations: { TMPDIR: apiTokenAt }
        })
      ).toBe('[REDACTED:secret]')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('starts srt in the Runner’s TMPDIR and hands a command in it the TMPDIR it declares', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const runnerTmp = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-runner-tmp-' })
      const launcherTmp = `${runnerTmp}/launcher-tmpdir`

      // As pinned srt does, the launcher sets the sandbox's TMPDIR over the one it was given.
      const { outcome } = yield* commanding(
        yield* commandForge,
        {
          run: 'declared',
          command: 'printf "%s\\n" "$TMPDIR"',
          env: { TMPDIR: '/declared/not-yet' },
          secrets: ['API_TOKEN'],
          secretValues: { API_TOKEN: 'sekrit-value-123' },
          secretDestinations: { API_TOKEN: apiTokenAt }
        },
        {
          sandbox: 'srt',
          srtStepCommand: [
            'sh',
            '-c',
            'printf %s "$TMPDIR" > "$0"; shift 5; exec env TMPDIR=/tmp/srt "$@"',
            launcherTmp
          ]
        }
      ).pipe(asRunnerWithTmpdir(runnerTmp))

      expect(yield* fs.readFileString(launcherTmp)).toBe(runnerTmp)
      expect(outcome.evidence?.commanded).toMatchObject({ status: 'exited', lastLine: '/declared/not-yet' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("gives a deploy command its target's Secrets as values, in no sandbox reference, and out of its log", () =>
    Effect.gen(function* () {
      const { outcome, body } = yield* commanding(yield* commandForge, {
        run: 'deploy',
        command: 'printf "%s %s\\n" "${#NPM_TOKEN}" "$NPM_TOKEN"',
        deploySecrets: { NPM_TOKEN: 'sekrit-value-123' }
      })

      expect(outcome.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })
      expect(body('changelog.log')).toBe('16 [REDACTED:secret]\n')
      expect(encodeUnknownJsonStringSync(outcome)).not.toContain('sekrit-value-123')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keeps a Secret that spans lines out of the log, whichever chunks the output comes in', () =>
    Effect.gen(function* () {
      const key = '-----BEGIN KEY-----\nAAAA1111BBBB\nCCCC2222DDDD\n-----END KEY-----'

      const { outcome, body } = yield* commanding(yield* commandForge, {
        run: 'print-key',
        command: 'printf "before\\n%s\\nafter\\n" "$DEPLOY_KEY"',
        secrets: ['DEPLOY_KEY'],
        secretValues: { DEPLOY_KEY: key },
        secretDestinations: { DEPLOY_KEY: apiTokenAt }
      })

      expect(outcome.status).toBe('completed')
      expect(body('changelog.log')).toBe('before\n[REDACTED:secret]\nafter\n')

      const chunks = ['x-----BEGIN KEY-----\nAA', 'AA1111BBBB\nCCCC22', '22DDDD\n-----END KEY-----y']
      const redacted = yield* Stream.fromIterable(chunks).pipe(redactingSecrets([key]), Stream.mkString)

      expect(redacted).toBe('x[REDACTED:secret]y')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails, running nothing, a command whose Secret names no host it may go to', () =>
    Effect.gen(function* () {
      const { outcome, created } = yield* commanding(yield* commandForge, {
        run: 'changelog',
        command: '.kitman/changelog',
        secrets: ['API_TOKEN'],
        secretValues: { API_TOKEN: 'sekrit-value-123' }
      })

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toContain('API_TOKEN name no host')
      expect(created).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([
    { named: 'variable', command: { env: { GOMAXPROCS: '64' } } },
    {
      named: 'Secret',
      command: {
        secrets: ['GOMAXPROCS'],
        secretValues: { GOMAXPROCS: '64' },
        secretDestinations: { GOMAXPROCS: apiTokenAt }
      }
    }
  ])('fails, running nothing, a command whose $named names a thread budget variable', ({ command }) =>
    Effect.gen(function* () {
      const { outcome, created } = yield* commanding(yield* commandForge, {
        run: 'changelog',
        command: '.kitman/changelog',
        ...command
      })

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toContain('GOMAXPROCS name a thread budget variable')
      expect(created).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails, running nothing, a command whose Secret is a Claude subscription', () =>
    Effect.gen(function* () {
      const { outcome, created } = yield* commanding(yield* commandForge, {
        run: 'changelog',
        command: '.kitman/changelog',
        secrets: ['CLAUDE_CODE_OAUTH_TOKEN'],
        secretValues: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-planted' },
        secretDestinations: { CLAUDE_CODE_OAUTH_TOKEN: apiTokenAt }
      })

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toContain('CLAUDE_CODE_OAUTH_TOKEN is a Claude subscription login')
      expect(created).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives a command in srt its Secrets as references, which only its proxy swaps for values', () =>
    Effect.gen(function* () {
      const { outcome, srt } = yield* commanding(
        yield* commandForge,
        {
          run: 'token',
          command: 'printf %s "$API_TOKEN"',
          secrets: ['API_TOKEN'],
          secretValues: { API_TOKEN: 'sekrit-value-123' },
          secretDestinations: { API_TOKEN: apiTokenAt }
        },
        { sandbox: 'srt' }
      )

      if (srt === undefined) return yield* Effect.die('the command ran outside srt')

      expect(outcome.evidence?.commanded).toMatchObject({ status: 'exited', outputTail: 'secret://team/API_TOKEN' })
      expect(yield* srt.registry).toEqual({
        'secret://team/API_TOKEN': { value: 'sekrit-value-123', hosts: ['api.example.test'] }
      })

      const registryDirectory = (yield* srt.registryPath).replace(/\/registry\.json$/u, '')

      expect(yield* srt.settings).toMatchObject({
        filesystem: { denyRead: expect.arrayContaining([registryDirectory]) }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('stops swapping a Secret Kitman revokes while the command runs', () =>
    Effect.gen(function* () {
      const asked: unknown[] = []

      const { outcome } = yield* commanding(
        yield* commandForge,
        {
          run: 'token',
          command: 'sleep 1; cat "$KITMAN_TEST_REGISTRY"',
          secrets: ['API_TOKEN'],
          secretValues: { API_TOKEN: 'sekrit-value-123' },
          secretDestinations: { API_TOKEN: apiTokenAt }
        },
        {
          sandbox: 'srt',
          revokedSecrets: (_, held) => Effect.sync(() => asked.push(held)).pipe(Effect.as(['API_TOKEN']))
        }
      )

      expect(asked[0]).toEqual([{ name: 'API_TOKEN', version: 'v1' }])
      expect(outcome.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0, outputTail: '{}' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails, as nothing ran, a command whose revision names no commit', () =>
    Effect.gen(function* () {
      const { outcome, created } = yield* commanding(
        yield* commandForge,
        { run: 'changelog', command: '.kitman/changelog' },
        { revision: 'origin/no-such-branch' }
      )

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toMatch(/^changelog could not be set up to run: /u)
      expect(created).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails, rather than leave it to be interrupted, a command its Runner could not start', () =>
    Effect.gen(function* () {
      const { outcome } = yield* commanding(
        yield* commandForge,
        {
          run: 'changelog',
          command: '.kitman/changelog',
          secrets: ['API_TOKEN'],
          secretValues: { API_TOKEN: 'sekrit-value-123' },
          secretDestinations: { API_TOKEN: apiTokenAt }
        },
        { sandbox: 'srt', srtStepCommand: ['/kitman-test/no-such-srt-step'] }
      )

      expect(outcome.status).toBe('failed')
      expect(outcome.failureSummary).toMatch(/^changelog failed on its Runner: /u)
      expect(outcome.failureSummary).not.toContain('sekrit-value-123')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'pushes what a command that exits 0 changed to the Run’s branch, and reports the commit and the Run’s change',
    () =>
      Effect.gen(function* () {
        const origin = yield* commandForge

        const { outcome } = yield* commanding(origin, {
          run: 'bump',
          command: '.kitman/bump',
          args: ['1.2.3'],
          branch: 'kitman/run-1',
          runBase: 'origin/main'
        })

        const pushed = yield* branchHead(origin, 'kitman/run-1')

        expect(pushed).toBeDefined()
        expect(outcome.evidence?.pushed).toBe(pushed)
        expect(yield* runCommand('git', ['-C', origin, 'show', `${pushed}:VERSION`])).toBe('1.2.3\n')
        expect(outcome.evidence?.boundary).toMatchObject({ kind: 'change', changedPaths: ['VERSION'] })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('asks to push only for a command whose change goes to the Run’s branch', () =>
    Effect.gen(function* () {
      const askedBy = (branch: { readonly branch?: string }) =>
        Effect.gen(function* () {
          const asked: string[] = []

          yield* commanding(
            yield* commandForge,
            { run: 'bump', command: '.kitman/bump', args: ['1.2.3'], ...branch },
            {
              forgeAccess: ({ id }, purpose) =>
                Effect.sync(() => {
                  asked.push(`${id} ${purpose}`)

                  return undefined
                })
            }
          )

          return [...new Set(asked)]
        })

      expect(yield* askedBy({})).toEqual(['verification-1 fetch'])
      expect(yield* askedBy({ branch: 'kitman/run-1' })).toEqual(['verification-1 fetch', 'verification-1 push'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('signs off the commit of what a command changed only in a repository that asks for it', () =>
    Effect.gen(function* () {
      const signOffsWith = (signOff: boolean) =>
        Effect.gen(function* () {
          const origin = yield* commandForge

          yield* commanding(
            origin,
            { run: 'bump', command: '.kitman/bump', args: ['1.2.3'], branch: 'kitman/run-1' },
            { signOff }
          )

          return yield* runCommand('git', [
            '-C',
            origin,
            'log',
            '-1',
            '--format=%(trailers:key=Signed-off-by,valueonly,separator=%x2C)',
            'kitman/run-1'
          ])
        })

      expect(yield* signOffsWith(true)).toBe('Kitman <runner@kitman.invalid>\n')
      expect(yield* signOffsWith(false)).toBe('\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves the Run’s branch as it was when a command fails, changes nothing, or has no branch', () =>
    Effect.gen(function* () {
      const origin = yield* commandForge

      const failing = yield* commanding(origin, {
        run: 'bump',
        command: '.kitman/bump',
        args: ['1.2.3', '1'],
        branch: 'kitman/run-1'
      })

      const unchanged = yield* commanding(origin, { run: 'noop', command: 'true', branch: 'kitman/run-1' })

      const unbranched = yield* commanding(origin, { run: 'bump', command: '.kitman/bump', args: ['1.2.3'] })

      expect(failing.outcome.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 1 })
      expect(unchanged.outcome.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })
      expect(unbranched.outcome.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })

      for (const { outcome } of [failing, unchanged, unbranched]) expect(outcome.evidence?.pushed).toBeUndefined()

      expect(yield* branchHead(origin, 'kitman/run-1')).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('the file a command line runs', () => {
  it.each([
    ['.kitman/changelog --since v1', '.kitman/changelog'],
    ['FOO=1 BAR=2 .kitman/x', '.kitman/x'],
    ['sh .kitman/changelog', '.kitman/changelog'],
    ['bash -e ./smoke.sh', './smoke.sh'],
    ['bun scripts/release.ts', 'scripts/release.ts'],
    ['bun run scripts/release.ts', 'scripts/release.ts'],
    ['python3 manage.py check', 'manage.py'],
    ['bun run build', undefined],
    ['bash -c "echo hi"', undefined],
    ['python -m pkg.module', undefined],
    ['make release', undefined],
    ['sleep 5', undefined]
  ])('%s runs %s', (line, file) => {
    expect(commandFile(line)).toBe(file)
  })

  it.live('is missing, running nothing, when an interpreter’s script is not in the checkout', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-replica-' })
      const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-seed-' })
      const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-origin-' })

      yield* runCommand('git', ['-C', seed, 'init', '--initial-branch', 'main'])
      yield* fs.writeFileString(`${seed}/README`, 'hi\n')
      yield* runCommand('git', ['-C', seed, 'add', '--all'])
      yield* runCommand('git', [
        '-C',
        seed,
        '-c',
        'user.name=K',
        '-c',
        'user.email=k@example.test',
        'commit',
        '-m',
        'i'
      ])
      yield* runCommand('git', ['clone', '--bare', seed, origin])

      const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.die('no checks to look up') })({
        ...work(origin, 'origin/main'),
        checks: [],
        command: { run: 'smoke' }
      })

      expect(outcome).toMatchObject({ status: 'completed', evidence: { commanded: { status: 'missing' } } })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe("running a base sync's after-merge", () => {
  const syncStep = (origin: string): AgentStepWorkUnit => {
    const { kind: _kind, revision: _revision, checks: _checks, ...unit } = work(origin, 'origin/main')

    return {
      ...unit,
      kind: 'agent_step',
      attempt: 1,
      brief: { stepAttemptId: unit.id, harness: 'pi', prompt: 'Sync', outputSchema: { type: 'object' } },
      stepCredential: 'credential',
      checkout: 'write',
      mergeTarget: 'main'
    }
  }

  /** With a lockfile that names a package, so the install runs bun: CI's image has no npm. */
  const writeManifest = (worktree: string, postinstall: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(
        `${worktree}/package.json`,
        encodeJsonStringSync({ name: 'after-merge', workspaces: ['pkg'], scripts: { postinstall } })
      )
      yield* fs.makeDirectory(`${worktree}/pkg`)
      yield* fs.writeFileString(`${worktree}/pkg/package.json`, '{ "name": "pkg" }')
      yield* fs.writeFileString(
        `${worktree}/bun.lock`,
        '{"lockfileVersion":2,"configVersion":1,"workspaces":{"":{"name":"after-merge"},"pkg":{"name":"pkg"}},"packages":{"pkg":["pkg@workspace:pkg"]}}'
      )
    })

  it.live('runs the approved command in its directory with each argument as one, and reports how it exited', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const worktree = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-after-merge-' })
      const git = (...args: string[]) => runCommand('git', ['-C', worktree, ...args])
      yield* git('init', '--quiet')
      yield* settleCheckout(worktree)
      yield* fs.makeDirectory(`${worktree}/app`)
      yield* fs.writeFileString(`${worktree}/app/.keep`, '')
      yield* writeManifest(worktree, 'echo installed > left.txt')
      yield* git('add', '--all')
      yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '--quiet', '-m', 'init')

      const ran = yield* afterMergeRunner(undefined)(
        syncStep(worktree),
        noRepositoryNetwork,
        worktree,
        { command: `sh -c 'printf "%s|" "$@" > TARGET; echo done' sh --target`, workingDirectory: 'app' },
        ['origin/main; rm -rf .'],
        undefined
      )

      expect(ran).toMatchObject({ exitCode: 0, output: 'done\n' })
      expect(yield* fs.readFileString(`${worktree}/app/TARGET`)).toBe('--target|origin/main; rm -rf .|')
      expect(yield* git('status', '--porcelain')).toBe('?? app/TARGET\n')

      const failed = yield* afterMergeRunner(undefined)(
        syncStep(worktree),
        noRepositoryNetwork,
        worktree,
        { command: 'echo no; exit 3' },
        [],
        undefined
      )

      expect(failed).toMatchObject({ exitCode: 3, output: 'no\n' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('installs first, and puts back the tracked files the install changed before the command runs', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const worktree = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-after-merge-' })
      const git = (...args: string[]) => runCommand('git', ['-C', worktree, ...args])
      yield* git('init', '--quiet')
      yield* settleCheckout(worktree)
      yield* fs.writeFileString(`${worktree}/tracked.txt`, 'as merged\n')
      yield* fs.writeFileString(`${worktree}/command.txt`, 'as merged\n')
      yield* fs.writeFileString(`${worktree}/deleted.txt`, 'as merged\n')
      yield* fs.writeFileString(`${worktree}/.gitignore`, 'node_modules\n')
      yield* writeManifest(
        worktree,
        'echo installed > tracked.txt && rm deleted.txt && mkdir -p node_modules && echo yes > node_modules/installed && echo yes > left.txt'
      )
      yield* git('add', '--all')
      yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '--quiet', '-m', 'init')

      const ran = yield* afterMergeRunner(undefined)(
        syncStep(worktree),
        noRepositoryNetwork,
        worktree,
        { command: 'cat node_modules/installed left.txt tracked.txt deleted.txt; echo rewritten > command.txt; true' },
        [],
        undefined
      )

      expect(ran).toMatchObject({ exitCode: 0, output: 'yes\nyes\nas merged\nas merged\n' })
      expect(yield* git('status', '--porcelain')).toBe(' M command.txt\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  /** A worktree whose install runs `postinstall`. */
  const installing = (postinstall: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const worktree = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-after-merge-' })
      const git = (...args: string[]) => runCommand('git', ['-C', worktree, ...args])
      yield* git('init', '--quiet')
      yield* settleCheckout(worktree)
      yield* fs.makeDirectory(`${worktree}/a`)
      yield* fs.writeFileString(`${worktree}/a/tracked`, 'as merged\n')
      yield* writeManifest(worktree, postinstall)
      yield* git('add', '--all')
      yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '--quiet', '-m', 'init')

      return { worktree, git }
    })

  it.live('removes what the install left, and keeps what the command wrote beside it or in its place', () =>
    Effect.gen(function* () {
      const { worktree, git } = yield* installing(
        'mkdir -p gen [x] && echo i > gen/installed && echo i > gen/replaced && echo i > "[x]/*" && git init -q nested && echo i > nested/file'
      )

      const ran = yield* afterMergeRunner(undefined)(
        syncStep(worktree),
        noRepositoryNetwork,
        worktree,
        {
          command:
            'echo c > gen/mine && echo c > x && rm gen/replaced && mkdir gen/replaced && echo c > gen/replaced/mine'
        },
        [],
        undefined
      )

      expect(ran.exitCode).toBe(0)
      expect(yield* git('status', '--porcelain', '--untracked-files=all')).toBe(
        '?? gen/mine\n?? gen/replaced/mine\n?? x\n'
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('removes nothing through a link the command put in place of a directory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-after-merge-outside-' })
      yield* fs.makeDirectory(`${outside}/b`)
      yield* fs.writeFileString(`${outside}/b/file`, 'kept\n')
      yield* fs.writeFileString(`${outside}/file`, 'kept\n')

      const { worktree, git } = yield* installing(
        'mkdir -p a/b left && echo i > a/b/file && echo i > a/file && echo i > left/file && echo i > leaf'
      )

      const ran = yield* afterMergeRunner(undefined)(
        syncStep(worktree),
        noRepositoryNetwork,
        worktree,
        {
          command: `rm -r a left leaf && ln -s '${outside}' a && ln -s '${outside}' left && ln -s '${outside}/file' leaf`
        },
        [],
        undefined
      )

      expect(ran.exitCode).toBe(0)
      expect(yield* fs.readFileString(`${outside}/b/file`)).toBe('kept\n')
      expect(yield* fs.readFileString(`${outside}/file`)).toBe('kept\n')
      expect(yield* git('status', '--porcelain')).toBe(' D a/tracked\n?? a\n?? left\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is refused on a shared Runner without a sandbox', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const worktree = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-after-merge-' })

      const refused = yield* Effect.flip(
        afterMergeRunner({
          apiUrl: 'https://kitman.example.test',
          runner: {
            workRoot: worktree,
            bundleCache: worktree,
            kitmanConfigDir: worktree,
            authStore: worktree
          },
          backend: undefined
        })(syncStep(worktree), noRepositoryNetwork, worktree, { command: 'true' }, [], undefined)
      )

      expect(refused.message).toBe('A shared Runner runs commands only in `srt` or `docker`.')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('what a local check leaves running', () => {
  it.live(
    'ends with the check, and what the setup started only once every check ran',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-left-running-' })
        const starts = (name: string) => `'${process.execPath}' detach.cjs > ${name}.pid`

        const pidOf = (name: string) =>
          fs.readFileString(`${checkout}/${name}.pid`).pipe(Effect.map(Number), Effect.orDie)

        yield* fs.writeFileString(`${checkout}/detach.cjs`, startsDetachedSleep)
        yield* Effect.addFinalizer(() =>
          Effect.forEach(['setup', 'first'], name => Effect.map(pidOf(name), stopProcess), { discard: true })
        )

        const alive: Record<string, readonly boolean[]> = {}

        const ran = yield* runLocalChecks({
          checkout,
          checks: [
            { name: 'first', command: starts('first') },
            { name: 'second', command: 'true' }
          ],
          setup: { command: starts('setup') },
          network: { hosts: [], privateHosts: [] },
          secrets: {},
          repositoryHost: undefined,
          onCheck: ({ name }) =>
            name === 'first'
              ? Effect.void
              : Effect.map(Effect.all([pidOf('setup'), pidOf('first')]), pids => {
                  alive[name] = pids.map(processAlive)
                })
        })

        expect(ran.map(({ name, status }) => [name, status])).toEqual([
          ['first', 'passed'],
          ['second', 'passed']
        ])
        expect(alive).toEqual({ second: [true, false] })
        expect(processAlive(yield* pidOf('setup'))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    30_000
  )
})

describe('a failed check run again on a fresh service', () => {
  type Outcome = 'passed' | 'failed' | 'skipped'

  /** A run of `bun run test` whose JUnit report holds `tests`, or that only printed `printed`. */
  const ran = (
    tests: Readonly<Record<string, Outcome>>,
    options: {
      readonly printed?: readonly string[]
      readonly passed?: boolean
      readonly fileIds?: readonly string[]
    } = {}
  ) => {
    const reports = Object.keys(tests).length === 0 ? [] : [junitOf(tests)]
    const printed = options.printed ?? []
    const passed = options.passed ?? (!Object.values(tests).includes('failed') && printed.length === 0)
    const { failedTests, ...checked } = checkTests(reports, printed)

    return {
      evidence: {
        name: 'test',
        command: 'bun run test',
        status: passed ? ('passed' as const) : ('failed' as const),
        exitCode: passed ? 0 : 1,
        durationMs: 10,
        outputTail: passed ? 'ok' : 'failed',
        ...(options.fileIds === undefined ? undefined : { fileIds: options.fileIds }),
        tests: { ...checked, ...(passed || failedTests === undefined ? undefined : { failedTests }) }
      },
      statuses: testOutcomes(reports),
      printed,
      onPostgres: true
    }
  }

  it('fails on the tests that failed again, keeping as diagnostics those that failed only again after passing first', () => {
    const settled = afterFreshService(
      ran({ a: 'failed', b: 'failed', c: 'passed' }),
      ran({ a: 'passed', b: 'failed', c: 'failed' })
    )

    expect(settled).toMatchObject({
      status: 'failed',
      durationMs: 20,
      tests: {
        failedTests: ['db > b'],
        environmentFailure: { exitCode: 1, failedTests: ['db > a'], outputTail: 'failed', retryFailedTests: ['db > c'] }
      }
    })
  })

  it('passes once every first failure passed again, whatever failed only again after passing first', () => {
    const settled = afterFreshService(
      ran({ a: 'failed', b: 'failed', c: 'passed' }),
      ran({ a: 'passed', b: 'passed', c: 'failed' })
    )

    expect(settled).toMatchObject({
      status: 'passed',
      tests: { environmentFailure: { failedTests: ['db > a', 'db > b'] } }
    })
    expect(settled).not.toHaveProperty('exitCode')
    expect(settled.tests.failedTests).toBeUndefined()
  })

  it('clears no test the run again skipped, though it passed', () => {
    const first = ran({ a: 'failed' })
    const settled = afterFreshService(first, ran({ a: 'skipped' }))

    expect(settled).toMatchObject({ status: 'failed', exitCode: 1, tests: { failedTests: ['db > a'] } })
    expect(settled.tests.environmentFailure).toBeUndefined()
  })

  it('clears no failure past the 50 it names when each failed again', () => {
    const failing = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`t${index}`, 'failed' as const]))
    const first = ran(failing)
    const settled = afterFreshService(first, ran({ ...failing, t0: 'passed' }))

    expect(settled.status).toBe('failed')
    expect(settled.tests.environmentFailure?.failedTests).toEqual(['db > t0'])
    expect(settled.tests.failedTests).toHaveLength(50)
    expect(settled.tests.failedTests).not.toContain('db > t0')
  })

  it('knows a printed failure as the test a later report names with its file', () => {
    const first = ran({}, { printed: ['db > writes'] })

    expect(
      afterFreshService(first, ran({ 'writes.test.ts > db > writes': 'failed' })).tests.environmentFailure
    ).toBeUndefined()
    expect(afterFreshService(first, ran({ 'writes.test.ts > db > writes': 'passed' })).status).toBe('passed')
  })

  it('keeps the first failure, its log first, when every test failed again, or the run again names none', () => {
    const first = ran({}, { printed: ['a'], fileIds: ['first'] })

    expect(afterFreshService(first, ran({}, { printed: ['a'], fileIds: ['again'] }))).toEqual({
      ...first.evidence,
      fileIds: ['first', 'again'],
      tests: { ...first.evidence.tests, environmentJudged: true }
    })
    expect(afterFreshService(first, ran({}, { passed: false })).outputTail).toBe('failed')
  })

  it('passes a check whose first failure named no test once it passes, the run again’s log first', () => {
    const settled = afterFreshService(
      ran({}, { passed: false, fileIds: ['first'] }),
      ran({}, { passed: true, fileIds: ['again'] })
    )

    expect(settled).toMatchObject({ status: 'passed', exitCode: 0, fileIds: ['again', 'first'] })
    expect(settled.tests.environmentFailure).toEqual({ exitCode: 1, outputTail: 'failed' })
  })

  it('keeps the tests either run ran out of those the run again skipped', () => {
    const settled = afterFreshService(ran({ a: 'failed', b: 'passed' }), ran({ a: 'passed', b: 'skipped' }))

    expect(settled.status).toBe('passed')
    expect(settled.tests.skippedTests).toEqual([])
    expect(settled.tests.skipped).toBe(0)
    expect(settled.tests.ranDigests).toContain(testDigest('db > b'))
  })

  it('clears skipped tests on rerun, or records skippedRerun when they still skip or fail', () => {
    const cleared = afterFreshService(
      ran({ a: 'skipped', b: 'passed' }),
      ran({ a: 'passed', b: 'passed' }),
      { reported: [], printed: [] },
      ['db > a']
    )

    expect(cleared.status).toBe('passed')
    expect(cleared.tests.skippedTests).toEqual([])
    expect(cleared.tests.skippedRerun).toBeUndefined()
    expect(cleared.tests.environmentFailure).toBeUndefined()

    const flakedOther = afterFreshService(
      ran({ a: 'skipped', b: 'passed' }),
      ran({ a: 'passed', b: 'failed' }),
      { reported: [], printed: [] },
      ['db > a']
    )

    expect(flakedOther.status).toBe('passed')
    expect(flakedOther.tests.skippedTests).toEqual([])
    expect(flakedOther.tests.skippedRerun).toBeUndefined()
    expect(flakedOther.tests.environmentFailure?.retryFailedTests).toEqual(['db > b'])

    const stillSkipped = afterFreshService(
      ran({ a: 'skipped', b: 'passed' }),
      ran({ a: 'skipped', b: 'passed' }),
      { reported: [], printed: [] },
      ['db > a']
    )

    expect(stillSkipped.status).toBe('passed')
    expect(stillSkipped.tests.skippedTests).toEqual(['db > a'])
    expect(stillSkipped.tests.skippedRerun).toEqual({ skippedTests: ['db > a'] })

    const failedOnRerun = afterFreshService(
      ran({ a: 'skipped', b: 'passed' }),
      ran({ a: 'failed', b: 'passed' }),
      { reported: [], printed: [] },
      ['db > a']
    )

    expect(failedOnRerun.status).toBe('failed')
    expect(failedOnRerun.tests.failedTests).toEqual(['db > a'])
    expect(failedOnRerun.tests.skippedTests).toEqual([])
    expect(failedOnRerun.tests.skippedRerun).toEqual({ failedTests: ['db > a'] })

    const failedFirstAndAgain = afterFreshService(
      ran({ a: 'skipped', x: 'failed' }),
      ran({ a: 'passed', x: 'failed' }),
      { reported: ['db > x'], printed: [] },
      ['db > a']
    )

    expect(failedFirstAndAgain.status).toBe('failed')
    expect(failedFirstAndAgain.tests.skippedTests).toEqual([])
    expect(failedFirstAndAgain.tests.skippedRerun).toBeUndefined()
    expect(failedFirstAndAgain.tests.failedTests).toEqual(['db > x'])

    const crashedWithoutReports = afterFreshService(
      ran({ a: 'skipped', b: 'passed' }, { fileIds: ['first'] }),
      ran({}, { passed: false, fileIds: ['again'] }),
      { reported: [], printed: [] },
      ['db > a']
    )

    expect(crashedWithoutReports.status).toBe('passed')
    expect(crashedWithoutReports.exitCode).toBe(0)
    expect(crashedWithoutReports.outputTail).toBe('ok')
    expect(crashedWithoutReports.fileIds).toEqual(['first', 'again'])
    expect(crashedWithoutReports.tests.skippedTests).toEqual(['db > a'])
    expect(crashedWithoutReports.tests.skippedRerun).toEqual({ rerunFailed: true })
    expect(crashedWithoutReports.tests.failedTests).toBeUndefined()
    expect(crashedWithoutReports.tests.environmentFailure).toBeUndefined()

    const partialCrashedReport = afterFreshService(
      ran({ a: 'skipped', b: 'skipped', c: 'passed' }),
      ran({ a: 'passed', c: 'passed' }, { passed: false }),
      { reported: [], printed: [] },
      ['db > a', 'db > b']
    )

    expect(partialCrashedReport.status).toBe('passed')
    expect(partialCrashedReport.exitCode).toBe(0)
    expect(partialCrashedReport.tests.skippedTests).toEqual(['db > b'])
    expect(partialCrashedReport.tests.skippedRerun).toEqual({ rerunFailed: true })
    expect(partialCrashedReport.tests.ranDigests).toContain(testDigest('db > a'))
  })

  it('credits a skipped test only with its own result, not that of another test of its name', () => {
    const settled = afterFreshService(
      ran({ 'a.test.ts > reads': 'skipped', 'b.test.ts > reads': 'passed' }),
      ran({ 'a.test.ts > reads': 'passed', 'b.test.ts > reads': 'failed' }, { printed: ['db > reads'] }),
      { reported: [], printed: [] },
      ['a.test.ts > db > reads']
    )

    expect(settled.status).toBe('passed')
    expect(settled.tests).toMatchObject({ passed: 1, failed: 1, skipped: 0, skippedTests: [] })
    expect(settled.tests.skippedRerun).toBeUndefined()
    expect(settled.tests.environmentFailure?.retryFailedTests).toEqual(['b.test.ts > db > reads'])

    const unreported = afterFreshService(
      ran({ 'a.test.ts > reads': 'skipped', 'b.test.ts > reads': 'passed' }),
      ran({ 'b.test.ts > reads': 'failed' }, { printed: ['db > reads'] }),
      { reported: [], printed: [] },
      ['a.test.ts > db > reads']
    )

    expect(unreported.tests.skippedRerun).toEqual({ rerunFailed: true })
  })

  it('does not take a suite’s tests for a skipped test of the suite’s name', () => {
    const report = vitestJunitOf({ 'reads > child': 'passed', other: 'passed' })
    const again = ran({ other: 'passed' })

    const settled = afterFreshService(
      ran({ reads: 'skipped', other: 'passed' }),
      { ...again, evidence: { ...again.evidence, tests: checkTests([report]) }, statuses: testOutcomes([report]) },
      { reported: [], printed: [] },
      ['db > reads']
    )

    expect(settled.tests.skippedTests).toEqual(['db > reads'])
    expect(settled.tests.skippedRerun).toEqual({ rerunFailed: true })
  })

  it('keeps a failure that named no test when the run again was only for skipped tests', () => {
    const first = ran({ a: 'skipped', b: 'passed' }, { passed: false })
    const again = ran({ a: 'passed', b: 'passed' })
    const settled = afterFreshService(first, again, { reported: [], printed: [] }, ['db > a'])

    expect(settled).toMatchObject({ status: 'failed', exitCode: 1, tests: { skippedTests: [] } })
    expect(settled.tests.environmentFailure).toBeUndefined()
    expect(settled.tests.environmentJudged).toBeUndefined()

    expect(afterFreshService(first, again, undefined, ['db > a']).status).toBe('passed')
  })

  it('records printed rerun failures for skipped tests as failed rather than missed, with or without JUnit reports', () => {
    const withOtherReport = afterFreshService(
      ran({ 'db.test.ts > reads': 'skipped', 'other.test.ts > broken': 'failed' }),
      ran({ 'other.test.ts > broken': 'failed' }, { printed: ['db.test.ts > db > reads'] }),
      { reported: [], printed: [] },
      ['db.test.ts > db > reads']
    )

    expect(withOtherReport.status).toBe('failed')
    expect(withOtherReport.tests.skippedTests).toEqual([])
    expect(withOtherReport.tests.skipped).toBe(0)
    expect(withOtherReport.tests.failedTests).toEqual(['other.test.ts > db > broken', 'db.test.ts > db > reads'])
    expect(withOtherReport.tests.skippedRerun).toEqual({ failedTests: ['db.test.ts > db > reads'] })
    expect(withOtherReport.tests.ranDigests).toContain(testDigest('db.test.ts > db > reads'))

    const withoutReport = afterFreshService(
      ran({ 'db.test.ts > reads': 'skipped', 'other.test.ts > passes': 'passed' }),
      ran({}, { printed: ['db.test.ts > db > reads'], passed: false }),
      { reported: [], printed: [] },
      ['db.test.ts > db > reads']
    )

    expect(withoutReport.status).toBe('failed')
    expect(withoutReport.tests.skippedTests).toEqual([])
    expect(withoutReport.tests.skipped).toBe(0)
    expect(withoutReport.tests.failedTests).toEqual(['db.test.ts > db > reads'])
    expect(withoutReport.tests.skippedRerun).toEqual({ failedTests: ['db.test.ts > db > reads'] })
    expect(withoutReport.tests.ranDigests).toContain(testDigest('db.test.ts > db > reads'))

    const withoutReportPreExisting = afterFreshService(
      ran({ 'db.test.ts > reads': 'skipped', 'other.test.ts > broken': 'failed' }),
      ran({}, { printed: ['db.test.ts > db > reads'], passed: false }),
      { reported: [], printed: [] },
      ['db.test.ts > db > reads']
    )

    expect(withoutReportPreExisting.status).toBe('failed')
    expect(withoutReportPreExisting.tests.skippedTests).toEqual([])
    expect(withoutReportPreExisting.tests.skippedRerun).toEqual({ failedTests: ['db.test.ts > db > reads'] })
    expect(withoutReportPreExisting.tests.failedTests).toEqual([
      'other.test.ts > db > broken',
      'db.test.ts > db > reads'
    ])
  })

  it('clears a skipped test that passed in rerun statuses even when its digest sorted past the 100,000 digest cap', () => {
    const statuses = new Map<string, 'passed' | 'failed' | 'skipped'>()
    const digests: string[] = []

    for (let i = 0; i <= 100_000; i++) {
      const id = `db > test ${i}`

      statuses.set(id, 'passed')
      digests.push(testDigest(id))
    }

    const boundedDigests = digests.sort().slice(0, 100_000)

    expect(boundedDigests).not.toContain(testDigest('db > test 20882'))

    const rerunAll = {
      evidence: {
        name: 'test',
        command: 'bun run test',
        status: 'passed' as const,
        exitCode: 0,
        durationMs: 10,
        outputTail: 'ok',
        tests: {
          reports: 1,
          passed: 100_001,
          failed: 0,
          skipped: 0,
          skippedTests: [],
          ranDigests: boundedDigests
        }
      },
      statuses,
      printed: [],
      onPostgres: true
    }

    const clearedPass = afterFreshService(
      ran({ 'test 20882': 'skipped', 'test 0': 'passed' }),
      rerunAll,
      { reported: [], printed: [] },
      ['db > test 20882']
    )

    expect(clearedPass.status).toBe('passed')
    expect(clearedPass.tests.skippedTests).toEqual([])
    expect(clearedPass.tests.skippedRerun).toBeUndefined()
    expect(clearedPass.tests.ranDigests).toContain(testDigest('db > test 20882'))

    const rerunWithPreExistingFailure = {
      ...rerunAll,
      evidence: {
        ...rerunAll.evidence,
        status: 'failed' as const,
        exitCode: 1,
        tests: { ...rerunAll.evidence.tests, failed: 1, failedTests: ['db > broken'] }
      },
      statuses: new Map([...statuses, ['db > broken', 'failed' as const]])
    }

    const clearedUnderFailure = afterFreshService(
      ran({ 'test 20882': 'skipped', broken: 'failed' }),
      rerunWithPreExistingFailure,
      { reported: [], printed: [] },
      ['db > test 20882']
    )

    expect(clearedUnderFailure.status).toBe('failed')
    expect(clearedUnderFailure.tests.skippedTests).toEqual([])
    expect(clearedUnderFailure.tests.skippedRerun).toBeUndefined()
    expect(clearedUnderFailure.tests.ranDigests).toContain(testDigest('db > test 20882'))
  })

  it('keeps unresolved rerun skipped tests and overflow counts when the union of skipped tests exceeds 10,000', () => {
    const bIds = Array.from({ length: 9_999 }, (_, index) => `db > b${String(index).padStart(4, '0')}`)

    const firstStatuses = new Map<string, 'passed' | 'failed' | 'skipped'>([
      ...bIds.map(id => [id, 'skipped' as const] as const),
      ['db > z', 'skipped']
    ])

    const againStatuses = new Map<string, 'passed' | 'failed' | 'skipped'>([
      ['db > a', 'skipped'],
      ['db > z', 'skipped']
    ])

    const first = {
      evidence: {
        name: 'test',
        command: 'bun run test',
        status: 'passed' as const,
        exitCode: 0,
        durationMs: 10,
        outputTail: 'ok',
        tests: {
          reports: 1,
          passed: 1,
          failed: 0,
          skipped: 10_000,
          skippedTests: [...bIds, 'db > z'].sort(),
          ranDigests: [testDigest('db > ok')]
        }
      },
      statuses: firstStatuses,
      printed: [],
      onPostgres: true
    }

    const again = {
      evidence: {
        name: 'test',
        command: 'bun run test',
        status: 'passed' as const,
        exitCode: 0,
        durationMs: 10,
        outputTail: 'ok',
        tests: {
          reports: 1,
          passed: 1,
          failed: 0,
          skipped: 2,
          skippedTests: ['db > a', 'db > z'],
          ranDigests: [testDigest('db > ok')]
        }
      },
      statuses: againStatuses,
      printed: [],
      onPostgres: true
    }

    const settled = afterFreshService(first, again, { reported: [], printed: [] }, ['db > z'])

    expect(settled.tests.skippedTests).toHaveLength(10_000)
    expect(settled.tests.skippedTests).toContain('db > z')
    expect(settled.tests.skipped).toBe(10_001)
    expect(settled.tests.skippedRerun).toEqual({ skippedTests: ['db > z'] })

    const baseline = {
      reports: 1,
      passed: 2,
      failed: 0,
      skipped: 10_000,
      skippedTests: ['db > a', ...bIds].sort(),
      ranDigests: [testDigest('db > ok'), testDigest('db > z')].sort()
    }

    expect(testsNotRun(settled.tests, baseline)).toEqual({
      skippedSinceBaseline: ['db > z'],
      newNotRun: []
    })
  })

  it('credits rerun passes in counts when keepFirst preserves a first run that skipped its only test', () => {
    const settled = afterFreshService(
      ran({ only: 'skipped' }),
      ran({ only: 'passed' }, { passed: false }),
      { reported: [], printed: [] },
      ['db > only']
    )

    expect(settled.status).toBe('passed')
    expect(settled.exitCode).toBe(0)
    expect(settled.tests.passed).toBe(1)
    expect(settled.tests.failed).toBe(0)
    expect(settled.tests.skipped).toBe(0)
    expect(settled.tests.skippedTests).toEqual([])
    expect(settled.tests.ranDigests).toContain(testDigest('db > only'))
    expect(ranNoTests({ outputTail: settled.outputTail, tests: settled.tests })).toBe(false)
  })
})

/**
 * A JUnit report of file `db`, as vitest writes one: a test's name holds its suites', and a suite whose setup hook
 * failed is a failed test of its own, its tests skipped.
 */
const vitestJunitOf = (tests: Readonly<Record<string, 'passed' | 'failed' | 'skipped'>>) =>
  `<testsuite>${Object.entries(tests)
    .map(([name, outcome]) => {
      const body = { passed: '', failed: '<failure type="HookTimeoutError"/>', skipped: '<skipped/>' }[outcome]

      return `<testcase classname="db" name="${name.replaceAll('>', '&gt;')}">${body}</testcase>`
    })
    .join('')}</testsuite>`

/** A JUnit report of suite `db` with each test's outcome, as `bun test` writes one. */
const junitOf = (tests: Readonly<Record<string, 'passed' | 'failed' | 'skipped'>>) =>
  `<testsuite>${Object.entries(tests)
    .map(([name, outcome]) => {
      const [file, test] = name.includes(' > ') ? [name.split(' > ')[0], name.split(' > ').at(-1)] : [undefined, name]
      const body = { passed: '', failed: '<failure/>', skipped: '<skipped/>' }[outcome]

      return `<testcase${file === undefined ? '' : ` file="${file}"`} classname="db" name="${test}">${body}</testcase>`
    })
    .join('')}</testsuite>`
