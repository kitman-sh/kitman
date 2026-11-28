import * as BunServices from '@effect/platform-bun/BunServices'
import { decodeJsonString, decodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import {
  checkTests,
  PackageRegistryHosts,
  RunFileRefused,
  testDigest,
  testOutcomes,
  type RunFileRecord,
  type VerificationWorkUnit
} from '@kitman/core'
import { afterEach, describe, expect, it, vi } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Option from 'effect/Option'
import { tmpdir } from 'node:os'
import { runCommand } from './command'
import type { ContainerRun, ContainerRunner } from './docker-sandbox'
import { dockerCheckDaemon, type StartCheckDocker } from './check-docker'
import { CheckPostgresUnavailable, type StartCheckPostgres } from './check-postgres'
import { lateDockerDaemon, portOf } from './half-close.test-support'
import { commandHostProbe, probeSandboxHost } from './sandbox-host'
import { unixSocketsAllowed } from './unix-sockets.test-support'
import {
  afterFreshService,
  sampleMetrics,
  verificationExecutor,
  type CheckRunFiles,
  type KnownEvidence
} from './verification-executor'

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

describe('deploying', () => {
  /** An origin whose `main` holds `mainScript` as `.kitman/deploy` and whose tag `v2` holds `tagScript`; null holds none. */
  const deployForge = (scripts: {
    readonly main: string | null
    readonly tag: string | null
    readonly mode?: number
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-seed-' })
      const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-origin-' })
      const git = (...args: string[]) => runCommand('git', ['-C', seed, ...args])

      const commitWith = (script: string | null, message: string) =>
        Effect.gen(function* () {
          yield* fs.remove(`${seed}/.kitman`, { recursive: true, force: true })

          if (script !== null) {
            yield* fs.makeDirectory(`${seed}/.kitman`, { recursive: true })
            yield* fs.writeFileString(`${seed}/.kitman/deploy`, script)
            yield* fs.chmod(`${seed}/.kitman/deploy`, scripts.mode ?? 0o755)
          }

          yield* fs.writeFileString(`${seed}/README.md`, `${message}\n`)
          yield* git('add', '--all')
          yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', message)
        })

      yield* git('init', '--initial-branch', 'main')
      yield* commitWith(scripts.tag, 'tagged')
      yield* git('tag', 'v2')
      yield* commitWith(scripts.main, 'main')
      yield* runCommand('git', ['clone', '--bare', seed, origin])

      return origin
    })

  const deploying = (origin: string) =>
    ({
      ...work(origin, 'origin/main'),
      checks: [],
      deploy: { tag: 'v2', previousTag: 'v1', runsScript: true }
    }) satisfies VerificationWorkUnit

  const deploy = (origin: string, runner: { readonly deploys?: boolean; readonly toldToRun?: boolean } = {}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-replica-' })
      const work = deploying(origin)

      return yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up'),
        ...(runner.deploys === false ? undefined : { runsDeployScripts: true })
      })(runner.toldToRun === false ? { ...work, deploy: { tag: 'v2', previousTag: 'v1' } } : work)
    })

  const script = (body: string) => `#!/bin/sh\n${body}\n`

  it.effect('finds no deploy script on the base branch head or the tag, and runs nothing', () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(yield* deployForge({ main: null, tag: null }))

      expect(outcome).toMatchObject({ status: 'completed', evidence: { deployed: { status: 'none' } } })
      expect(outcome.evidence?.deployed).not.toHaveProperty('exitCode')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('counts a script that is not executable as none', () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(yield* deployForge({ main: script('exit 0'), tag: null, mode: 0o644 }))

      expect(outcome.evidence?.deployed?.status).toBe('none')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("runs the base branch head's script with the tag and previous tag, its exit code naming the outcome", () =>
    Effect.gen(function* () {
      const origin = yield* deployForge({
        main: script(
          'echo "args $1 $2"; cat README.md; echo "kitman-deploy: rolled_back v2 failed verify; rolled back to v1"; exit 2'
        ),
        tag: script('exit 0')
      })

      const outcome = yield* deploy(origin)

      expect(outcome.evidence?.deployed).toEqual({
        status: 'rolled_back',
        exitCode: 2,
        detail: 'v2 failed verify; rolled back to v1'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("takes the outcome from the exit code, not from what the script's last line says", () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(
        yield* deployForge({ main: script('echo "kitman-deploy: deployed all good"; exit 1'), tag: null })
      )

      expect(outcome.evidence?.deployed).toMatchObject({ status: 'failed', exitCode: 1, detail: 'all good' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('names a release candidate the script published and did not deploy published', () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(
        yield* deployForge({
          main: script('echo "kitman-deploy: published $1 to npm under next; production was not deployed"'),
          tag: null
        })
      )

      expect(outcome.evidence?.deployed).toEqual({
        status: 'published',
        exitCode: 0,
        detail: 'v2 to npm under next; production was not deployed'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("runs the tag's own script from the tag when the base branch head has none", () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(
        yield* deployForge({ main: null, tag: script('echo "kitman-deploy: deployed $1 from $(cat README.md)"') })
      )

      expect(outcome.evidence?.deployed).toEqual({ status: 'deployed', exitCode: 0, detail: 'v2 from tagged' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fetches a tag pushed since the clone that no fetched branch reaches, and deploys from it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* deployForge({ main: null, tag: null })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-replica-' })

      const executor = verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up'),
        runsDeployScripts: true
      })

      expect((yield* executor(deploying(origin))).evidence?.deployed?.status).toBe('none')

      const side = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-side-' })
      const git = (...args: string[]) => runCommand('git', ['-C', side, ...args])

      yield* runCommand('git', ['clone', '--quiet', origin, side])
      yield* git('checkout', '--quiet', '--orphan', 'side')
      yield* fs.makeDirectory(`${side}/.kitman`, { recursive: true })
      yield* fs.writeFileString(`${side}/.kitman/deploy`, script('echo "kitman-deploy: deployed $1"'))
      yield* fs.chmod(`${side}/.kitman/deploy`, 0o755)
      yield* git('add', '--all')
      yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '--quiet', '-m', 'side')
      yield* git('tag', 'v3')
      yield* git('push', '--quiet', 'origin', 'refs/tags/v3')

      const outcome = yield* executor({
        ...deploying(origin),
        id: 'verification-2',
        deploy: { tag: 'v3', runsScript: true }
      })

      expect(outcome.evidence?.deployed).toEqual({ status: 'deployed', exitCode: 0, detail: 'v3' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('names an unknown exit code failed, with the redacted end of its output when it printed no last line', () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(
        yield* deployForge({ main: script('echo "token=hunter22secret"; echo "it broke"; exit 7'), tag: null })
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
      const origin = yield* deployForge({ main: script('echo "backed up the database"; sleep 30'), tag: null })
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
        '.kitman/deploy did not exit in time: backed up the database'
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('hands a found script back, running nothing, unless the deploy tells this Runner and it runs scripts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const marks = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-deploy-marks-' })
      const origin = yield* deployForge({ main: script(`touch ${marks}/ran`), tag: null })

      for (const runner of [{ toldToRun: false }, { deploys: false }]) {
        const outcome = yield* deploy(origin, runner)

        expect(outcome).toMatchObject({ status: 'completed', evidence: { deployScriptFound: true } })
        expect(outcome.evidence).not.toHaveProperty('deployed')
      }

      expect(yield* fs.exists(`${marks}/ran`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('answers none on any Runner for a repository without one', () =>
    Effect.gen(function* () {
      for (const runner of [{ toldToRun: false }, { deploys: false }]) {
        const outcome = yield* deploy(yield* deployForge({ main: null, tag: null }), runner)

        expect(outcome.evidence?.deployed?.status).toBe('none')
      }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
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

describe('verificationExecutor', () => {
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

  it.effect('installs what the root lockfile names in both checkouts before a benchmark prepares', () =>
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

  it.effect('installs what the root lockfile names before its checks run', () =>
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

  /**
   * apps/web depends on utils, which needs kit, as the Release gate's checkout needed @nuxt/kit through
   * @nuxt/test-utils: Bun's isolated linker links kit only beside utils in node_modules/.bun. The postinstall removes
   * that link as the broken install left it.
   */
  const unlinkedWorkspace = (unlink: string, lockfileComment = '') => ({
    'package.json': `{"name":"demo","workspaces":["apps/*"],"scripts":{"postinstall":"${unlink}"}}`,
    'apps/web/package.json': '{"name":"web","dependencies":{"utils":"file:../../vendor/utils"}}',
    'vendor/utils/package.json':
      '{"name":"utils","version":"1.0.0","main":"index.js","dependencies":{"kit":"file:../kit"}}',
    'vendor/utils/index.js': "require('kit')",
    'vendor/kit/package.json': '{"name":"kit","version":"1.0.0","main":"index.js"}',
    'vendor/kit/index.js': '',
    'bun.lock': `{
  ${lockfileComment}
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": { "name": "demo", },
    "apps/web": { "name": "web", "dependencies": { "utils": "file:../../vendor/utils", }, },
  },
  "packages": {
    "web": ["web@workspace:apps/web"],
    "web/utils": ["utils@file:vendor/utils", { "dependencies": { "kit": "file:../kit" } }],
    "web/utils/kit": ["kit@file:vendor/kit", {}],
  }
}
`
  })

  const unlinkOnce =
    'test -e .unlinked-once || { touch .unlinked-once; rm node_modules/.bun/utils@*/node_modules/kit; }'

  const resolvesKit = { name: 'resolves', command: `cd apps/web && bun -e "require('utils')"` }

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
      const host = yield* withManifest(unlinkedWorkspace('rm -f node_modules/.bun/utils@*/node_modules/kit'))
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
    const declared = { '.kitman/checks.json': '{ "services": ["postgres"] }' }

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

    it.effect('gives the checks of each checkout a fresh one of their own, stopped once they have run', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* withManifest(declared)
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const fake = fakePostgres()

        const outcome = yield* verificationExecutor({
          rootDir,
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

    it.effect('starts none for a repository that declares nothing', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const fake = fakePostgres()

        const outcome = yield* verificationExecutor({
          rootDir,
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

    it.effect('runs a failed check of a repository that declares nothing only once', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const runs = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-runs-' })}/runs`
        const fake = fakePostgres()

        const outcome = yield* verificationExecutor({
          rootDir,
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

    it.effect('fails the verification, rather than skipping the tests, when the Runner cannot start one', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* withManifest(declared)
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

        const outcome = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
          ...work(host.origin, host.revision),
          checks: [urlCheck]
        })

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary: '.kitman/checks.json asks for a Postgres, and this Runner cannot start one.'
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('fails the verification on a declaration it cannot read', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* withManifest({ '.kitman/checks.json': '{ "services": ["redis"] }' })
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const fake = fakePostgres()

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          postgres: fake.postgres
        })({
          ...work(host.origin, host.revision),
          checks: [urlCheck]
        })

        expect(outcome.status).toBe('failed')
        expect(outcome.failureSummary).toContain('naming only "postgres"')
        expect(fake.started).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    const onServices = { '.kitman/checks.json': '{ "services": ["postgres"], "checks": ["db", "db2"] }' }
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
    const reportingOn = (byPort: Readonly<Record<number, Readonly<Record<string, Outcome>>>>) => ({
      name: 'db',
      command: `case "$POSTGRES_URL" in ${Object.entries(byPort)
        .map(
          ([port, tests]) =>
            `*:${port}/*) printf '%s' '${junitOf(tests)}' > "$KITMAN_RUN_FILES_DIR/junit.xml"; exit ${Object.values(tests).includes('failed') ? 1 : 0};;`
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
          known: () => Effect.succeed(options.known?.(host) ?? []),
          postgres: fake.postgres
        })({ ...work(host.origin, host.revision), checks: [...(options.checks ?? [check])] })

        return { outcome, fake }
      })

    it.effect(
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

    it.effect('reports a check that fails again on the fresh one as it first failed', () =>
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

    it.effect('runs no check again that fails at the baseline too', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(failingOn([head, atBaseline]))

        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'failed' }])
        expect(outcome.evidence?.head.checks[0]?.tests).not.toHaveProperty('environmentJudged')
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('runs no check again that the declaration does not name, though it ran on the Postgres', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(failingOn([head], 'typecheck'), {
          checks: [failingOn([head], 'typecheck'), failingOn([], 'db')]
        })

        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'typecheck', status: 'failed', outputTail: '(fail) db > writes\n' },
          { name: 'db', status: 'passed' }
        ])
        expect(outcome.evidence?.head.checks[0]?.tests).not.toHaveProperty('environmentJudged')
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('gives each check it runs again a fresh one of its own', () =>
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

    it.effect('fails the verification, charging no test, when the fresh one will not start', () =>
      Effect.gen(function* () {
        const { outcome } = yield* verifyWith(failingOn([head]), { refuses: 'verification-1-rerun-1' })

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary: 'The checks need a Postgres, which this Runner could not start: docker is not running'
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('charges the failed tests the run again did not show passing, and not those it did', () =>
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

    it.effect('passes a check whose run again fails only tests that passed on its first run', () =>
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

    it.effect('charges a test that failed on the run again and never ran on the first', () =>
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

    it.effect('runs a failure again whose tests pass at the baseline, though another fails there', () =>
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

    it.effect('runs no failure again whose test the baseline skipped, though the baseline passed', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(
          reportingOn({ [head]: { a: 'failed' }, [atBaseline]: { a: 'skipped' } })
        )

        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'failed' }])
        expect(outcome.evidence?.head.checks[0]?.tests).not.toHaveProperty('environmentJudged')
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('runs the baseline again when its evidence is cached, and reports that evidence no more', () =>
      Effect.gen(function* () {
        const { outcome, fake } = yield* verifyWith(failingOn([head]), {
          known: ({ baselineTree }) => [{ tree: baselineTree, name: 'db', command: failingOn([head]).command }]
        })

        expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed' }])
        expect(outcome.evidence?.baseline?.checks).toEqual([])
        expect(fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('runs a cached head failure again that no fresh one judged, and reuses one that one did', () =>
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

    it.effect('in srt, lets a check reach only that Postgres’s port, through a tunnel on its own loopback', () =>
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

    it.effect('fails the verification once, with the tunnel’s reason, when srt cannot reach that Postgres', () =>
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
          known: () => Effect.succeed([]),
          postgres: fake.postgres,
          sandbox: yield* fakeSrtSandbox(['sh', `${dir}/srt`], rootDir, config)
        })({ ...work(host.origin, host.revision), checks: [urlCheck] })

        expect(outcome.status).toBe('failed')
        expect(outcome.failureSummary).toContain('could not reach the Postgres .kitman/checks.json asks for')
        expect(outcome.failureSummary).toContain('Postgres did not answer through it')
        expect(outcome.evidence).toBeUndefined()
        expect(fake.stopped).toEqual(fake.started)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('in srt on macOS, lets a check reach that Postgres only by the Runner’s socket for it', ctx =>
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

    it.effect('in docker, puts that Postgres on each check’s network, where the check reaches it by name', () =>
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

    it.effect('runs on the head alone beside other checks, which the baseline runs without it', () =>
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
      'on the host, gets its own daemon and a Docker and gitlab-ci-local config of its own, and none of the Runner’s',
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
            docker: fake.docker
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
          expect(plain?.outputTail).toBe('unix:///var/run/docker.sock')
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
          ranDigests: [testDigest('a.test.ts > runs')]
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
          })({ ...work(host.origin, host.revision), checks: [pipelineCheck] })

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
            network: { allowedDomains: expect.arrayContaining([`127.0.0.1:${relayPort}`]) },
            filesystem: { denyRead: expect.arrayContaining(['~', rootDir, runner.kitmanConfigDir]) }
          })
          expect(settings).not.toMatchObject({
            network: { allowedDomains: expect.arrayContaining(['127.0.0.1:23751']) }
          })
          expect(settings).not.toMatchObject({ network: { allowUnixSockets: expect.anything() } })
          expect(fake.started).toEqual([
            {
              id: 'verification-1',
              network: { hosts: ['kitman.test', ...PackageRegistryHosts, 'github.com', 'deb.debian.org'] }
            }
          ])
          expect(fake.stopped).toEqual(['verification-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(
      'in srt, opens the Postgres tunnel and then the Docker one, and runs a pipeline check needing both inside them',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const host = yield* withManifest({ '.kitman/checks.json': '{ "services": ["postgres"] }' })
          const { rootDir, runner } = yield* runnerState
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-srt-' })
          const fake = fakeDaemon()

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
              '  -) case "$2" in *:5432) printf N ;; *:2375) printf \'HTTP/1.0 200 OK\\r\\n\\r\\nOK\' ;; esac ;;',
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
            known: () => Effect.succeed([]),
            postgres,
            docker: fake.docker,
            sandbox: { backend: 'srt', srtCommand: ['sh', `${dir}/srt`], apiUrl: 'https://kitman.test', runner }
          })({
            ...work(host.origin, host.revision),
            checks: [
              {
                ...pipelineCheck,
                command:
                  'printf "%s|%s|" "$POSTGRES_URL" "$DOCKER_HOST"; socat - TCP:127.0.0.1:5432; socat - TCP:127.0.0.1:2375 | tail -c 2'
              }
            ]
          })

          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'passed', outputTail: 'postgres://kitman:pw@127.0.0.1:5432/kitman|tcp://127.0.0.1:2375|NOK' }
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
          failureSummary: 'A shared Runner runs verifications only in `srt` or `docker`.'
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
          const host = yield* withManifest({ '.kitman/checks.json': '{ "services": ["postgres"] }' })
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
    Effect.sync(() => {
      stored.set(
        request.url.split('/').at(-1) ?? '',
        Predicate.isTagged(request.body, 'Uint8Array') ? new TextDecoder().decode(request.body.body) : ''
      )

      return HttpClientResponse.fromWeb(request, new Response(null, { headers: { etag: '"etag"' } }))
    })
  )

  /** The bytes storage holds for the file Kitman slotted under `name`. */
  const body = (name: string) => stored.get(`file-${created.findIndex(file => file.name === name) + 1}`)

  return { runFiles, created, body, storage }
}

describe('what a check records', () => {
  const recorded = (
    checks: VerificationWorkUnit['checks'],
    options: { readonly refuse?: readonly string[]; readonly baseline?: boolean } = {}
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
        runFiles: { client: capability.runFiles, storage: capability.storage }
      })({ ...work(host.origin, options.baseline === true ? host.revision : main), checks })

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

  it.effect('keeps neither links nor subdirectories, and at most 50 files, in name order', () =>
    Effect.gen(function* () {
      const { created } = yield* recorded([
        {
          name: 'many',
          command: [
            'cd "$KITMAN_RUN_FILES_DIR"',
            'ln -s /etc/hostname link.txt',
            'mkdir nested && printf x > nested/inside.txt',
            'for n in $(seq -w 1 51); do printf "$n" > "f$n.txt"; done'
          ].join(' && ')
        }
      ])

      expect(created.map(file => file.name)).toEqual([
        'many.log',
        ...Array.from({ length: 50 }, (_, index) => `f${String(index + 1).padStart(2, '0')}.txt`)
      ])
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
})

/** A JUnit report of suite `db` with each test's outcome, as `bun test` writes one. */
const junitOf = (tests: Readonly<Record<string, 'passed' | 'failed' | 'skipped'>>) =>
  `<testsuite>${Object.entries(tests)
    .map(([name, outcome]) => {
      const [file, test] = name.includes(' > ') ? [name.split(' > ')[0], name.split(' > ').at(-1)] : [undefined, name]
      const body = { passed: '', failed: '<failure/>', skipped: '<skipped/>' }[outcome]

      return `<testcase${file === undefined ? '' : ` file="${file}"`} classname="db" name="${test}">${body}</testcase>`
    })
    .join('')}</testsuite>`
