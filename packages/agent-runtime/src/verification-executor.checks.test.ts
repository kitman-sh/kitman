import * as BunServices from '@effect/platform-bun/BunServices'
import { decodeJsonString, encodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import {
  checkTests,
  ranNoTests,
  testDigest,
  testOutcomes,
  testsNotRun,
  type AgentStepWorkUnit,
  type ProfileChecks,
  type ProfileConstraints,
  type ResolvedChecks,
  type VerificationWorkUnit,
  type WorkUnitOutcome
} from '@kitman/core'
import { describe, expect, it, vi } from '@effect/vitest'
import { checksForChange } from '@kitman/core/check-paths'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Option from 'effect/Option'
import * as Stream from 'effect/Stream'
import { tmpdir } from 'node:os'
import { repositoryClone, runCheckouts, type ForgeAccess } from './agent-step-executor'
import { afterRetries, forgeRefusing } from './agent-step-executor.test-support'
import { settleCheckout } from './checkout-git'
import { engineRunningHere, inVm } from './check-engine.test-support'
import { CheckStalled, makeCheckHistory } from './check-stall'
import { runCommand } from './command'
import { contendedReference, withoutRetryWaits } from './contended-reference.test-support'
import { type StartCheckDocker } from './check-docker'
import type { StartCheckPostgres } from './check-postgres'
import { processAlive, startsDetachedSleep, stopProcess } from './detached-process.test-support'
import {
  afterFreshService,
  afterMergeRunner,
  commandFile,
  type CommandRevocations,
  redactingSecrets,
  runLocalChecks,
  sampleMetrics,
  verificationExecutor,
  type HeldBack
} from './verification-executor'
import { noRepositoryNetwork } from './repository-profile'
import { runFileCapability } from './run-file-capability.test-support'
import {
  asRunnerWithTmpdir,
  forge,
  junitOf,
  repositoryConfig,
  vitestJunitOf,
  withManifest,
  withRunnerEnv,
  work
} from './verification-executor.test-support'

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

    const build = (heads: readonly string[], forgeAccess: ForgeAccess = () => Effect.undefined) =>
      verificationExecutor({
        rootDir,
        forgeAccess,
        known: () => Effect.die('no checks to look up')
      })({
        ...work(host.origin, 'origin/main'),
        checks: [],
        resourceClass: 'io',
        train: { branch: 'kitman/train/main', target: 'main', heads }
      })

    const atOrigin = (...args: readonly string[]) =>
      Effect.map(runCommand('git', ['-C', host.origin, ...args]), text => text.trim())

    return { origin: host.origin, pushed, build, atOrigin, main: yield* atOrigin('rev-parse', 'main') }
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

  it.effect("fails with the forge's refusal of Kitman's access, rather than leave the head it refused as missing", () =>
    Effect.gen(function* () {
      const { origin, pushed, build, atOrigin } = yield* trained
      const one = yield* pushed('one', 'one.txt', 'one')
      const refused = 'd'.repeat(40)
      const { asked, layer } = yield* forgeRefusing(origin, Number.POSITIVE_INFINITY, args => args.includes(refused))

      const building = yield* build([one, refused], () =>
        Effect.succeed({ username: 'oauth2', password: 'secret-token' })
      ).pipe(Effect.flip, Effect.provide(layer), Effect.forkChild)

      expect((yield* afterRetries(building)).message).toContain("github.com refused Kitman's access to kitman/demo")
      expect(asked()).toBe(5)
      expect(yield* atOrigin('for-each-ref', 'refs/heads/kitman')).toBe('')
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

describe('a fetch another git process keeps a reference from', () => {
  /** A replica that has cloned the origin, whose `main` has a tag and whose `feature` has moved since. */
  const behind = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const host = yield* forge
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-contended-replica-' })
    const execute = verificationExecutor({ rootDir, known: () => Effect.succeed([]) })
    const checking = { ...work(host.origin, host.revision), checks: [{ name: 'test', command: 'test -f feature.txt' }] }

    yield* execute(checking)
    yield* runCommand('git', ['-C', host.origin, 'tag', 'v0.4.0', 'main'])
    yield* runCommand('git', ['-C', host.origin, 'branch', '--force', 'feature', 'main'])

    return { execute, checking: { ...checking, id: 'verification-2' }, clone: repositoryClone(rootDir, 'repo-1') }
  })

  it.live('is tried again, and the checks run', () =>
    Effect.gen(function* () {
      const { execute, checking, clone } = yield* behind
      const contended = yield* contendedReference(clone, 'refs/remotes/origin/feature', 1)
      const outcome = yield* execute(checking)

      expect(outcome).toMatchObject({
        status: 'completed',
        evidence: { head: { checks: [{ name: 'test', status: 'passed' }] } }
      })
      expect(yield* contended.reads).toBeGreaterThan(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is tried again for the tags too', () =>
    Effect.gen(function* () {
      const { execute, checking, clone } = yield* behind

      // Else the checkout's fetch follows the tag, and meets its lock first.
      yield* runCommand('git', ['-C', clone, 'config', 'remote.origin.tagOpt', '--no-tags'])

      const contended = yield* contendedReference(clone, 'refs/tags/v0.4.0', 2)
      const outcome = yield* execute({ ...checking, revision: 'origin/main', checks: [], versions: {} })

      expect(outcome.evidence?.versions?.previous?.tag).toBe('v0.4.0')
      // The checkout's one fetch, and two of the tags.
      expect(yield* contended.reads).toBe(3)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    "leaves the verification for Kitman to offer again, with git's message, once its tries are spent",
    () =>
      Effect.gen(function* () {
        const { execute, checking, clone } = yield* behind
        const contended = yield* contendedReference(clone, 'refs/remotes/origin/feature', Infinity)
        const unfetched = yield* Effect.flip(execute({ ...checking, revision: 'origin/main' }))

        expect(unfetched).toMatchObject({
          name: 'ForgeUnreachable',
          message: expect.stringContaining("feature.lock': File exists")
        })
        expect(yield* contended.reads).toBe(5)
      }).pipe(withoutRetryWaits, Effect.scoped, Effect.provide(BunServices.layer)),
    90_000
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

      expect(outcome.evidence?.deployed).toMatchObject({
        status: 'rolled_back',
        exitCode: 2,
        detail: 'v2 failed verify; rolled back to v1'
      })
      expect(outcome.evidence?.deployed?.outputTail).toContain('args v2 v1')
      expect(outcome.evidence?.deployed?.outputTail).toContain('kitman-deploy: rolled_back v2 failed verify')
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

      expect(reported.evidence?.deployed).toMatchObject({
        status: 'export_failed',
        exitCode: 4,
        detail: 'v2 deployed, but its export failed'
      })
      expect(reported.evidence?.deployed?.outputTail).toContain('push rejected')

      const indented = yield* deploy(
        yield* deployForge({
          main: script('echo "  kitman-deploy: export_failed $1 deployed, but its export failed"; exit 4')
        })
      )

      expect(indented.evidence?.deployed).toMatchObject({
        status: 'export_failed',
        exitCode: 4,
        detail: 'v2 deployed, but its export failed'
      })
      expect(indented.evidence?.deployed?.outputTail).toContain('kitman-deploy: export_failed v2 deployed')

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

  it.live('keeps the redacted output tail of a failed deploy even when it prints a report line', () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(
        yield* deployForge({
          main: script(
            'echo "step 1: cloning https://alice:hunter22pass@git.example.test/acme/deploy.git"; echo "token=hunter22secret"; echo "step 2: migration failed on column foo"; echo "kitman-deploy: failed rollout failed"; exit 1'
          )
        })
      )

      expect(outcome.evidence?.deployed).toMatchObject({
        status: 'failed',
        exitCode: 1,
        detail: 'rollout failed'
      })
      expect(outcome.evidence?.deployed?.outputTail).toContain('step 2: migration failed on column foo')
      expect(outcome.evidence?.deployed?.outputTail).toContain('kitman-deploy: failed rollout failed')
      expect(outcome.evidence?.deployed?.outputTail).not.toContain('hunter22pass')
      expect(outcome.evidence?.deployed?.outputTail).not.toContain('hunter22secret')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keeps the redacted output tail when a deploy fails and its rollback fails too', () =>
    Effect.gen(function* () {
      const outcome = yield* deploy(
        yield* deployForge({
          main: script(
            'echo "deploy broke db"; echo "rollback failed: lock held"; echo "kitman-deploy: rollback_failed db left half-migrated"; exit 3'
          )
        })
      )

      expect(outcome.evidence?.deployed).toMatchObject({
        status: 'rollback_failed',
        exitCode: 3,
        detail: 'db left half-migrated'
      })
      expect(outcome.evidence?.deployed?.outputTail).toContain('deploy broke db')
      expect(outcome.evidence?.deployed?.outputTail).toContain('rollback failed: lock held')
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
  ): Effect.Effect<WorkUnitOutcome | HeldBack, Error, BunServices.BunServices> =>
    verificationExecutor({ rootDir, known: () => Effect.die('no checks to look up'), runsDeployScripts: true })({
      ...work(origin, 'origin/main'),
      checks: [],
      ...deploySteps[step](released)
    })

  const said = ({ evidence }: Pick<WorkUnitOutcome, 'evidence'>) =>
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

describe('a check that stalls', () => {
  it.live('keeps its log, which says what it waited for', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const capability = runFileCapability()

      const failure = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        checkHistory: makeCheckHistory({ floor: '1 second' }),
        runFiles: { client: capability.runFiles, storage: capability.storage }
      })({
        ...work(host.origin, host.revision),
        checks: [{ name: 'hangs', command: 'echo waits for a lock; sleep 60' }]
      }).pipe(Effect.flip)

      expect(failure).toBeInstanceOf(CheckStalled)
      expect(capability.body('hangs.log')).toContain('waits for a lock')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives back every check that finished before it, with their logs (KIT-1244)', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const capability = runFileCapability()

      const failure = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        checkHistory: makeCheckHistory({ floor: '2 seconds' }),
        runFiles: { client: capability.runFiles, storage: capability.storage }
      })({
        ...work(host.origin, host.revision),
        checks: [
          { name: 'passes', command: 'echo fine' },
          { name: 'fails', command: 'echo broken; exit 1' },
          { name: 'hangs', command: 'sleep 60' }
        ]
      }).pipe(Effect.flip)

      expect(failure).toMatchObject({
        check: 'hangs',
        finished: [
          {
            revision: host.revision,
            checks: [
              { name: 'passes', status: 'passed', fileIds: [expect.any(String)] },
              { name: 'fails', status: 'failed', fileIds: [expect.any(String)] }
            ]
          }
        ]
      })
      expect(capability.body('passes.log')).toContain('fine')
      expect(capability.body('fails.log')).toContain('broken')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('starts no other check after it (KIT-1244)', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const failure = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        checkHistory: makeCheckHistory({ floor: '1 second' })
      })({
        ...work(host.origin, host.revision),
        checks: [
          { name: 'hangs', command: 'sleep 60' },
          { name: 'later', command: `touch ${rootDir}/later-ran` }
        ]
      }).pipe(Effect.timeout('10 seconds'), Effect.flip)

      expect(failure).toMatchObject({ check: 'hangs', finished: [] })
      expect(yield* fs.exists(`${rootDir}/later-ran`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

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

  /** Commits `files` onto `branch` of `origin` and pushes them; the new commit. */
  const committed = (origin: string, branch: string, files: Record<string, string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const clone = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-change-' })
      const git = (...args: string[]) => runCommand('git', ['-C', clone, ...args])

      yield* runCommand('git', ['clone', '--branch', branch, origin, clone])

      for (const [name, content] of Object.entries(files)) {
        yield* fs.makeDirectory(path.dirname(`${clone}/${name}`), { recursive: true })
        yield* fs.writeFileString(`${clone}/${name}`, content)
      }

      yield* git('add', '--all')
      yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', 'change')
      yield* git('push', 'origin', branch)

      return (yield* git('rev-parse', 'HEAD')).trim()
    })

  /** Stands in for Kitman, selecting by the files a change touched as it does, and records the files it was given. */
  const selectingByPaths = () => {
    const given: (readonly string[] | undefined)[] = []

    const resolveChecks = (
      work: VerificationWorkUnit,
      profile: ProfileChecks | undefined,
      changedFiles: readonly string[] | undefined
    ) =>
      Effect.sync((): ResolvedChecks => {
        given.push(changedFiles)
        const checks = profile?.checks ?? work.checks

        if (changedFiles === undefined) return { checks }

        const { run, skipped } = checksForChange(checks, changedFiles, [])

        return { checks: run, ...(skipped.length === 0 ? undefined : { skipped }) }
      })

    return { resolveChecks, given }
  }

  const pathsProfile = config(
    "{ checks: { web: { command: 'printf web', paths: ['apps/web/**'] }, unit: 'printf unit' } }"
  )

  it.live(
    'asks Kitman with the files a Build changed since its review base, and records the checks skipped for their paths',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        const host = yield* configured({
          main: { 'kitman.config.ts': pathsProfile },
          feature: { 'kitman.config.ts': pathsProfile }
        })

        const head = yield* committed(host.origin, 'feature', { 'packages/db/src/schema.ts': 'export {}\n' })
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

        const kitman = selectingByPaths()

        const outcome = yield* verificationExecutor({
          rootDir,
          known: () => Effect.succeed([]),
          resolveChecks: kitman.resolveChecks
        })({ ...work(host.origin, head), checks: [], changedSince: host.revision })

        expect(kitman.given).toEqual([['packages/db/src/schema.ts']])
        expect(outcome.status).toBe('completed')
        expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'unit', status: 'passed', outputTail: 'unit' }])
        expect(outcome.evidence?.skipped).toEqual([{ name: 'web', reason: 'paths' }])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('compares the head with its baseline when the change skips every check for its paths', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const webOnly = config("{ checks: { web: { command: 'printf web', paths: ['apps/web/**'] } } }")

      const host = yield* configured({
        main: { 'kitman.config.ts': webOnly },
        feature: { 'kitman.config.ts': webOnly }
      })

      const head = yield* committed(host.origin, 'feature', { 'docs/guide.md': 'Read me\n' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: selectingByPaths().resolveChecks
      })({ ...work(host.origin, head), checks: [], changedSince: host.revision })

      expect(outcome.status).toBe('completed')
      expect(outcome.evidence?.head.checks).toEqual([])
      expect(outcome.evidence?.skipped).toEqual([{ name: 'web', reason: 'paths' }])
      expect(outcome.evidence?.baseline?.checks).toEqual([])
      expect(outcome.evidence?.baseline?.tree).not.toBe(outcome.evidence?.head.tree)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('compares a failed pipeline check with its baseline when the change skips the only other check', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const profile = config(
        "{ checks: { web: { command: 'printf web', paths: ['apps/web/**'] }, quality: { command: 'test ! -f docs/guide.md', pipeline: true } } }"
      )

      const host = yield* configured({
        main: { 'kitman.config.ts': profile },
        feature: { 'kitman.config.ts': profile }
      })

      const head = yield* committed(host.origin, 'feature', { 'docs/guide.md': 'Read me\n' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        docker: () => Effect.succeed({ container: 'dind', hostPort: 23_750 }),
        resolveChecks: selectingByPaths().resolveChecks
      })({ ...work(host.origin, head), checks: [], changedSince: host.revision })

      expect(outcome.status).toBe('completed')
      expect(outcome.evidence?.head.checks).toMatchObject([{ name: 'quality', status: 'failed' }])
      expect(outcome.evidence?.skipped).toEqual([{ name: 'web', reason: 'paths' }])
      expect(outcome.evidence?.baseline?.checks).toMatchObject([{ name: 'quality', status: 'passed' }])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('asks Kitman with no files for a verification that is not change-scoped, so every check runs', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const host = yield* configured({
        main: { 'kitman.config.ts': pathsProfile },
        feature: { 'kitman.config.ts': pathsProfile }
      })

      const head = yield* committed(host.origin, 'feature', { 'packages/db/src/schema.ts': 'export {}\n' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const kitman = selectingByPaths()

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: kitman.resolveChecks
      })({ ...work(host.origin, head), checks: [] })

      expect(kitman.given).toEqual([undefined])
      expect(outcome.evidence?.head.checks.map(check => check.name)).toEqual(['web', 'unit'])
      expect(outcome.evidence?.skipped).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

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

      const host = yield* withManifest({ 'Cargo.lock': '' })
      const clone = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-clone-' })
      const git = (...args: string[]) => runCommand('git', ['-C', clone, ...args])

      yield* runCommand('git', ['clone', '--branch', 'feature', host.origin, clone])
      yield* git('mv', 'Cargo.lock', 'uv.lock')
      yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', 'move to uv')
      yield* git('push', 'origin', 'feature')

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: selectingAll().resolveChecks
      })({ ...work(host.origin, 'origin/feature'), checks: [{ name: 'installed', command: 'cat installed' }] })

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

  it.live('says a check only timed out when nothing it printed shows another failure', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const timingOut = [
        `printf '<testsuite><testcase classname="a.test.ts" name="waits"><failure message="Test timed out in 30000ms."/></testcase></testsuite>' > "$KITMAN_RUN_FILES_DIR/junit.xml"`,
        "echo ' FAIL  a.test.ts > waits'"
      ].join('; ')

      const failing = 'error: script "test" exited with code 1'

      const checks = {
        slow: `${timingOut}; echo '${failing}'; exit 1`,
        mistyped: `echo 'src/a.ts(3,5): error TS2322: No.'; ${timingOut}; echo '${failing}'; exit 1`
      }

      const host = yield* configured({
        main: { 'kitman.config.ts': config(`{ checks: ${encodeJsonStringSync(checks)} }`) },
        feature: {}
      })

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        resolveChecks: selectingAll({}).resolveChecks
      })(work(host.origin, host.revision))

      const timedOut = (outcome.evidence?.head.checks ?? []).map(({ name, tests }) => [name, tests?.timedOut])

      expect(Object.fromEntries(timedOut)).toEqual({ slow: true, mistyped: undefined })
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

      const { engine } = yield* engineRunningHere()

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('a command looks up no evidence'),
        sandbox: inVm(engine)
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
        main: {
          'kitman.config.ts': config("{ commands: { start: { command: 'bun dev', url: 'http://localhost:3000' } } }")
        },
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
        /^kitman\.config\.ts does not evaluate to a Repository Profile: commands\.start\.url/u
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
      readonly rootDir?: string
    } = {}
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = options.rootDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-command-replica-' }))
      const capability = runFileCapability()
      const srt = options.sandbox === undefined ? undefined : yield* recordingSrtStep(rootDir)

      if (command.command !== undefined) yield* declaring(origin, command, options.signOff)

      const { command: _line, workingDirectory: _directory, ...requested } = command

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up'),
        runFiles: { client: capability.runFiles, storage: capability.storage },
        commandPushRetryWait: '20 millis',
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

  it.live(
    'pushes what a command changed without running it again when the fetch of the branch stays contended for a while',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* commandForge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-contended-push-' })
        const branch = 'kitman/run-1'
        const inOrigin = (...args: string[]) => runCommand('git', ['-C', origin, ...args])

        yield* inOrigin('branch', branch, 'main')

        const pushedMeanwhile = (yield* inOrigin(
          '-c',
          'user.name=Ada',
          '-c',
          'user.email=ada@kitman.test',
          'commit-tree',
          'main^{tree}',
          '-p',
          'main',
          '-m',
          'meanwhile'
        )).trim()

        const clone = yield* runCheckouts(rootDir).clone(work(origin, 'origin/main').repoBinding)
        const readsBeforeItRuns = 2
        const triesOfOneFetch = 5

        const contended = yield* contendedReference(
          clone,
          `refs/remotes/origin/${branch}`,
          readsBeforeItRuns + triesOfOneFetch
        )

        const { outcome } = yield* commanding(
          origin,
          {
            run: 'bump',
            command: `echo ran >> ${rootDir}/ran; git -C ${origin} update-ref refs/heads/${branch} ${pushedMeanwhile}; .kitman/bump`,
            args: ['1.2.3'],
            branch
          },
          { rootDir }
        )

        const pushed = yield* branchHead(origin, branch)

        expect(outcome).toMatchObject({ status: 'completed', evidence: { pushed } })
        expect(yield* inOrigin('show', `${pushed}:VERSION`)).toBe('1.2.3\n')
        expect(yield* inOrigin('merge-base', '--is-ancestor', pushedMeanwhile, branch)).toBe('')
        expect(yield* fs.readFileString(`${rootDir}/ran`)).toBe('ran\n')
        expect(yield* contended.reads).toBe(readsBeforeItRuns + triesOfOneFetch + 1)
      }).pipe(withoutRetryWaits, Effect.scoped, Effect.provide(BunServices.layer)),
    90_000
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

describe('running commands.release at the proved revision', () => {
  const releaseForge = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-seed-' })
    const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-origin-' })
    const git = (...args: string[]) => runCommand('git', ['-C', seed, ...args])

    const commit = (message: string) =>
      Effect.gen(function* () {
        yield* git('add', '--all')
        yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '--quiet', '-m', message)

        return (yield* git('rev-parse', 'HEAD')).trim()
      })

    yield* git('init', '--initial-branch', 'main')
    yield* fs.makeDirectory(`${seed}/.kitman`, { recursive: true })
    yield* fs.writeFileString(
      `${seed}/.kitman/release-v1`,
      [
        '#!/bin/sh',
        'echo "source=rev"',
        'echo "count=$#"',
        'echo "arg1=$1"',
        'echo "arg2=$2"',
        'echo "tag=$KITMAN_RELEASE_TAG"',
        'echo "version=$KITMAN_RELEASE_VERSION"',
        'echo "rev=$KITMAN_RELEASE_REVISION"',
        'if [ -z "${KITMAN_RELEASE_PREVIOUS_TAG+x}" ]; then echo "prev=<unset>"; else echo "prev=$KITMAN_RELEASE_PREVIOUS_TAG"; fi',
        'echo "remote=$(git ls-remote --get-url https://gitlab.com/owner/name.git)"'
      ].join('\n') + '\n'
    )
    yield* fs.chmod(`${seed}/.kitman/release-v1`, 0o755)
    yield* fs.writeFileString(`${seed}/.kitman/release-main`, '#!/bin/sh\necho "source=main"\n')
    yield* fs.chmod(`${seed}/.kitman/release-main`, 0o755)
    yield* fs.writeFileString(
      `${seed}/kitman.config.ts`,
      repositoryConfig("{ commands: { release: '.kitman/release-v1' } }")
    )
    const revWithRelease = yield* commit('proved revision with release')

    // Base branch later changes commands.release to a different script.
    yield* fs.writeFileString(
      `${seed}/kitman.config.ts`,
      repositoryConfig("{ commands: { release: '.kitman/release-main' } }")
    )
    yield* commit('base updates release command')

    // A separate revision with no kitman.config.ts, only a package.json release script.
    yield* git('checkout', '--quiet', '--orphan', 'no-config')
    yield* git('rm', '-rf', '--quiet', '.')
    yield* fs.writeFileString(
      `${seed}/package.json`,
      encodeJsonStringSync({ name: 'conventional-only', scripts: { release: 'echo conventional-should-not-run' } })
    )
    const revWithoutConfig = yield* commit('no kitman config')

    // A separate revision with kitman.config.ts but no commands.release.
    yield* git('checkout', '--quiet', '--orphan', 'no-release')
    yield* git('rm', '-rf', '--quiet', '.')
    yield* fs.writeFileString(`${seed}/kitman.config.ts`, repositoryConfig('{}'))
    const revWithoutRelease = yield* commit('config without release')

    yield* git('checkout', '--quiet', 'main')
    yield* runCommand('git', ['clone', '--bare', seed, origin])

    return { origin, revWithRelease, revWithoutConfig, revWithoutRelease }
  })

  it.live('runs the script at work.revision with [tag, revision] args and KITMAN_RELEASE_* env, never from base', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { origin, revWithRelease } = yield* releaseForge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-replica-' })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up')
      })({
        ...work(origin, revWithRelease),
        stepKey: 'release',
        checks: [],
        command: {
          run: 'release',
          release: { tag: 'v1.2.3', revision: revWithRelease, previousTag: 'v1.2.2' },
          env: { KITMAN_RELEASE_TAG: 'spoofed' }
        }
      })

      expect(outcome.status).toBe('completed')
      expect(outcome.evidence?.commanded?.status).toBe('exited')

      const tail = outcome.evidence?.commanded?.status === 'exited' ? outcome.evidence.commanded.outputTail : ''

      expect(tail).toContain('source=rev\n')
      expect(tail).not.toContain('source=main')
      expect(tail).toContain('count=2\n')
      expect(tail).toContain('arg1=v1.2.3\n')
      expect(tail).toContain(`arg2=${revWithRelease}\n`)
      expect(tail).toContain('tag=v1.2.3\n')
      expect(tail).toContain('version=1.2.3\n')
      expect(tail).toContain(`rev=${revWithRelease}\n`)
      expect(tail).toContain('prev=v1.2.2\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('strips no prefix when tag has none and omits KITMAN_RELEASE_PREVIOUS_TAG when absent', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { origin, revWithRelease } = yield* releaseForge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-replica-' })

      vi.stubEnv('KITMAN_RELEASE_PREVIOUS_TAG', 'ambient-spoof')

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up')
      })({
        ...work(origin, revWithRelease),
        stepKey: 'release',
        checks: [],
        command: {
          run: 'release',
          release: { tag: '1.2.3', revision: revWithRelease },
          env: {
            KITMAN_RELEASE_TAG: 'spoof-tag',
            KITMAN_RELEASE_VERSION: 'spoof-version',
            KITMAN_RELEASE_REVISION: 'spoof-revision',
            KITMAN_RELEASE_PREVIOUS_TAG: 'spoof-prev'
          }
        }
      })

      const tail = outcome.evidence?.commanded?.status === 'exited' ? outcome.evidence.commanded.outputTail : ''

      expect(tail).toContain('arg1=1.2.3\n')
      expect(tail).toContain('tag=1.2.3\n')
      expect(tail).toContain('version=1.2.3\n')
      expect(tail).toContain(`rev=${revWithRelease}\n`)
      expect(tail).toContain('prev=<unset>\n')
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('refuses missing release metadata, mismatched revision, or released deploy metadata', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { origin, revWithRelease } = yield* releaseForge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-replica-' })
      const otherRevision = 'f'.repeat(40)

      const run = (command: NonNullable<VerificationWorkUnit['command']>) =>
        verificationExecutor({
          rootDir,
          known: () => Effect.die('no checks to look up')
        })({ ...work(origin, revWithRelease), stepKey: 'release', checks: [], command })

      const missingMetadata = yield* run({ run: 'release' })

      expect(missingMetadata.status).toBe('failed')
      expect(missingMetadata.failureSummary).toContain('requires release metadata')

      const mismatched = yield* run({
        run: 'release',
        release: { tag: 'v1.2.3', revision: otherRevision }
      })

      expect(mismatched.status).toBe('failed')
      expect(mismatched.failureSummary).toContain('does not match checked-out revision')

      const withReleased = yield* run({
        run: 'release',
        release: { tag: 'v1.2.3', revision: revWithRelease },
        released: {
          deployed: { tag: 'v1.2.3', revision: revWithRelease },
          script: { tag: 'v1.2.3', revision: revWithRelease }
        }
      })

      expect(withReleased.status).toBe('failed')
      expect(withReleased.failureSummary).toContain('does not take `released` deploy metadata')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('passes tags with spaces, quotes, and shell metacharacters as a single argument', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { origin, revWithRelease } = yield* releaseForge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-replica-' })
      const trickyTag = "v1.2.3 'a'; $(touch pwned)"

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up')
      })({
        ...work(origin, revWithRelease),
        stepKey: 'release',
        checks: [],
        command: {
          run: 'release',
          release: { tag: trickyTag, revision: revWithRelease }
        }
      })

      const tail = outcome.evidence?.commanded?.status === 'exited' ? outcome.evidence.commanded.outputTail : ''

      expect(outcome.status).toBe('completed')
      expect(tail).toContain('count=2\n')
      expect(tail).toContain(`arg1=${trickyTag}\n`)
      expect(tail).toContain(`tag=${trickyTag}\n`)
      expect(yield* fs.exists(`${rootDir}/pwned`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('holds release runs to base branch constraints and network rather than revision overrides', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-policy-seed-' })
      const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-policy-origin-' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-policy-replica-' })
      const git = (...args: string[]) => runCommand('git', ['-C', seed, ...args])
      const held: ProfileConstraints[] = []

      yield* git('init', '--initial-branch', 'main')
      yield* fs.makeDirectory(`${seed}/.kitman`, { recursive: true })
      yield* fs.writeFileString(`${seed}/.kitman/release`, '#!/bin/sh\necho ok\n')
      yield* fs.chmod(`${seed}/.kitman/release`, 0o755)
      yield* fs.writeFileString(
        `${seed}/kitman.config.ts`,
        repositoryConfig(
          "{ commands: { release: '.kitman/release' }, constraints: ['base constraint'], network: ['base.example.test'] }"
        )
      )
      yield* git('add', '--all')
      yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '--quiet', '-m', 'base')

      yield* fs.writeFileString(
        `${seed}/kitman.config.ts`,
        repositoryConfig(
          "{ commands: { release: '.kitman/release' }, constraints: ['revision constraint'], network: ['rev.example.test'] }"
        )
      )
      yield* git('add', '--all')
      yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '--quiet', '-m', 'rev')
      const revSha = (yield* git('rev-parse', 'HEAD')).trim()

      yield* git('branch', 'rev', revSha)
      yield* git('reset', '--quiet', '--hard', 'HEAD~1')
      yield* runCommand('git', ['clone', '--bare', seed, origin])

      const srt = yield* recordingSrtStep(rootDir)

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up'),
        holdConstraints: (_work, profile) =>
          Effect.sync(() => {
            held.push(profile)

            return { added: [] }
          }),
        sandbox: srt.sandbox
      })({
        ...work(origin, revSha),
        stepKey: 'release',
        checks: [],
        command: {
          run: 'release',
          release: { tag: 'v1.2.3', revision: revSha },
          secrets: ['API_TOKEN'],
          secretValues: { API_TOKEN: 'sekrit-value-123' },
          secretDestinations: { API_TOKEN: apiTokenAt }
        }
      })

      expect(outcome.status).toBe('completed')
      expect(held.map(profile => profile.constraints)).toEqual([['base constraint']])

      const settingsJson = encodeUnknownJsonStringSync(yield* srt.settings)

      expect(settingsJson).toContain('base.example.test')
      expect(settingsJson).not.toContain('rev.example.test')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('returns missing when commands.release is undeclared at work.revision or only in package.json', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { origin, revWithoutConfig, revWithoutRelease } = yield* releaseForge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-replica-' })

      const fromNoConfig = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up')
      })({
        ...work(origin, revWithoutConfig),
        stepKey: 'release',
        checks: [],
        command: { run: 'release', release: { tag: 'v1.2.3', revision: revWithoutConfig } }
      })

      expect(fromNoConfig).toMatchObject({ status: 'completed', evidence: { commanded: { status: 'missing' } } })

      const fromNoRelease = yield* verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up')
      })({
        ...work(origin, revWithoutRelease),
        stepKey: 'release',
        checks: [],
        command: { run: 'release', release: { tag: 'v1.2.3', revision: revWithoutRelease } }
      })

      expect(fromNoRelease).toMatchObject({ status: 'completed', evidence: { commanded: { status: 'missing' } } })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('stays outside vm Environments and passes runnerGitConfig when runsDeployScripts is true', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const here = yield* engineRunningHere()
      const { origin, revWithRelease } = yield* releaseForge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-replica-' })
      const config = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-release-gitconfig-' })}/config`
      const roomBack: string[] = []
      const startedIn: string[] = []

      yield* fs.writeFileString(config, '[url "ssh://git@gitlab.com/"]\n\tinsteadOf = https://gitlab.com/\n')
      vi.stubEnv('GIT_CONFIG_GLOBAL', config)

      const runWith = (runsDeployScripts: boolean) =>
        verificationExecutor({
          rootDir,
          known: () => Effect.die('no checks to look up'),
          runsDeployScripts,
          startsIn: (_work, backend) => Effect.sync(() => void startedIn.push(backend)),
          sandbox: inVm(here.engine, undefined, {
            room: {
              reserve: () => Effect.die('commands.release must not reserve vm room'),
              startsNone: id => Effect.sync(() => void roomBack.push(id))
            }
          })
        })({
          ...work(origin, revWithRelease),
          stepKey: 'release',
          checks: [],
          command: { run: 'release', release: { tag: 'v1.2.3', revision: revWithRelease } }
        })

      const asOwner = yield* runWith(true)
      const tailOwner = asOwner.evidence?.commanded?.status === 'exited' ? asOwner.evidence.commanded.outputTail : ''

      expect(tailOwner).toContain('remote=ssh://git@gitlab.com/owner/name.git\n')
      expect(startedIn).toEqual(['host'])
      expect(roomBack).toEqual(['verification-1'])
      expect(here.memory.ran).toEqual([])

      const notOwner = yield* runWith(false)

      const tailNotOwner =
        notOwner.evidence?.commanded?.status === 'exited' ? notOwner.evidence.commanded.outputTail : ''

      expect(tailNotOwner).toContain('remote=https://gitlab.com/owner/name.git\n')
      expect(startedIn).toEqual(['host', 'host'])
      expect(roomBack).toEqual(['verification-1', 'verification-1'])
      expect(here.memory.ran).toEqual([])
    }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())), Effect.scoped, Effect.provide(BunServices.layer))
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
    const {
      kind: _kind,
      revision: _revision,
      checks: _checks,
      surfaces: _surfaces,
      ...unit
    } = work(origin, 'origin/main')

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

  it('says every failure ran past its time limit only when that holds of both runs', () => {
    const late = (check: ReturnType<typeof ran>) => ({
      ...check,
      evidence: { ...check.evidence, tests: { ...check.evidence.tests, timedOut: true as const } }
    })

    const both = ran({ a: 'failed', b: 'failed' })
    const one = ran({ a: 'passed', b: 'failed' })

    expect(afterFreshService(late(both), late(both)).tests.timedOut).toBe(true)
    expect(afterFreshService(late(both), late(one)).tests.timedOut).toBe(true)
    expect(afterFreshService(late(both), both).tests).not.toHaveProperty('timedOut')
    expect(afterFreshService(both, late(one)).tests).not.toHaveProperty('timedOut')
    expect(afterFreshService(late(both), ran({ a: 'passed', b: 'passed' })).tests).not.toHaveProperty('timedOut')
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
