import * as BunServices from '@effect/platform-bun/BunServices'
import { decodeJsonStringSync } from '@kitman/core/json'
import { checkTests, testDigest, testsNotRun, type VerificationWorkUnit } from '@kitman/core'
import { afterEach, describe, expect, it, vi } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { tmpdir } from 'node:os'
import { runCommand } from './command'
import type { StartCheckPostgres } from './check-postgres'
import { makeChecksUnderWay } from './checks-under-way'
import { CheckStalled, makeCheckHistory } from './check-stall'
import { verificationBudget } from './resource-budget'
import { resolvesKit, unlinkAlways, unlinkedWorkspace, unlinkOnce } from './unlinked-workspace.test-support'
import { verificationExecutor, type KnownEvidence } from './verification-executor'
import { probeCowSupport } from './warm-bases'
import {
  fakeDaemon,
  forge,
  givenChecks,
  pipelineCheck,
  postgresFor,
  withManifest,
  withRunnerEnv,
  work
} from './verification-executor.test-support'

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

// oxlint-disable-next-line effecttsgo/process-env -- the Runner reads its own environment
const runnerEnv = (name: string) => process.env[name]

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

  it.live('fails a stalled check with what the checks before it came to', () =>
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
          { name: 'passes', command: 'echo fine' },
          { name: 'hangs', command: 'echo waits for a lock; sleep 60' }
        ]
      }).pipe(Effect.flip)

      expect(failure).toMatchObject({
        check: 'hangs',
        finished: [{ revision: host.revision, checks: [{ name: 'passes', status: 'passed', outputTail: 'fine\n' }] }]
      })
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

  it.live('gives test the whole budget of its slot when it outlasts lint and typecheck', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-fake-systemd-' })
      const log = `${bin}/workers`

      // Shows the check the limits its scope was asked to set, then runs it without a scope.
      yield* fs.writeFileString(
        `${bin}/systemd-run`,
        `#!/bin/sh
while [ "$1" != -- ]; do
  case "$1" in
    --property=CPUQuota=*) export SCOPE_CPU_QUOTA="\${1#--property=CPUQuota=}" ;;
    --property=MemoryMax=*) export SCOPE_MEMORY_MAX="\${1#--property=MemoryMax=}" ;;
  esac
  shift
done
shift
exec "$@"
`
      )
      yield* fs.chmod(`${bin}/systemd-run`, 0o755)
      yield* withRunnerEnv('PATH', `${bin}:${runnerEnv('PATH') ?? ''}`)

      const budget = verificationBudget({ cores: 24, totalMemoryBytes: 32 * 1024 ** 3, computeConcurrency: 4 })

      const lasting = (name: string, seconds: number) => ({
        name,
        command: [
          `echo "$VITEST_MAX_WORKERS" >> '${log}'`,
          `sleep ${seconds}`,
          `echo "-$VITEST_MAX_WORKERS" >> '${log}'`,
          'printf %s "$VITEST_MAX_WORKERS $SCOPE_CPU_QUOTA $SCOPE_MEMORY_MAX"'
        ].join(' && ')
      })

      const outcome = yield* verificationExecutor({
        rootDir,
        known: () => Effect.succeed([]),
        budget,
        systemdScope: { scoped: true, platform: 'linux' }
      })({
        ...work(host.origin, host.revision),
        checks: [lasting('lint', 0.1), lasting('typecheck', 0.1), lasting('test', 1)]
      })

      const budgetOfTest = (checks: readonly { readonly name: string; readonly outputTail: string }[] | undefined) =>
        checks?.find(check => check.name === 'test')?.outputTail

      const whole = `${budget.workers} ${budget.cpuQuotaPercent}% ${budget.memoryMaxBytes}`

      expect({
        head: budgetOfTest(outcome.evidence?.head.checks),
        baseline: budgetOfTest(outcome.evidence?.baseline?.checks)
      }).toEqual({ head: whole, baseline: whole })

      let workers = 0

      const workersAtOnce = (yield* fs.readFileString(log))
        .trim()
        .split('\n')
        .map(change => (workers += Number(change)))

      expect(Math.max(...workersAtOnce)).toBeLessThanOrEqual(budget.workers)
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

      it.effect('gives each of several checks asked of files at the baseline only its own', () =>
        Effect.gen(function* () {
          const failing = (name: string, file: string) => ({
            ...skipping(testcase(file, 'fails', 'failed'), { [file]: testcase(file, 'fails') }, 'exit 1;'),
            name
          })

          const { evidence } = yield* verifySkipping(failing('test', reads), { checks: [failing('unit', other)] })

          expect(evidence?.baseline?.checks).toMatchObject([
            { name: 'unit', outputTail: `${other}\n` },
            { name: 'test', outputTail: `${reads}\n` }
          ])
          expect(evidence?.head.checks).toMatchObject([
            { tests: { failuresSince: { atBaseline: 'passed' } } },
            { tests: { failuresSince: { atBaseline: 'passed' } } }
          ])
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
              tests: {
                failuresSince: { atBaseline: 'passed' },
                skipsSince: { skippedSinceBaseline: [`${reads} > reads`] }
              }
            }
          ])
          expect(evidence?.baseline?.checks).toMatchObject([
            { outputTail: `${other}\n${reads}\n`, tests: { passed: 2 } }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.effect('sends back no failure Kitman holds that names no test, as nothing of it changed', () =>
        Effect.gen(function* () {
          const check = skipping(testcase(reads, 'reads'), {}, 'exit 1;')

          const { evidence } = yield* verifySkipping(check, {
            known: ({ tree }) => [
              {
                tree,
                name: 'test',
                command: check.command,
                evidence: {
                  name: 'test',
                  command: check.command,
                  status: 'failed',
                  exitCode: 1,
                  durationMs: 10,
                  outputTail: 'coverage is below its threshold',
                  tests: checkTests([testcase(reads, 'reads')])
                }
              }
            ]
          })

          expect(evidence?.head.checks).toEqual([])
          expect(evidence?.baseline?.checks).toMatchObject([{ command: check.fullCommand }])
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

  it.effect("compares with the default branch's head once a base branch was squash-merged and deleted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { origin } = yield* forge
      const clone = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-clone-' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
      const git = (...args: readonly string[]) => runCommand('git', ['-C', clone, ...args])

      const commit = (message: string) =>
        git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', message)

      yield* runCommand('git', ['clone', origin, clone])
      yield* git('checkout', '-b', 'parent')
      yield* fs.writeFileString(`${clone}/parent.txt`, 'parent')
      yield* git('add', '--all')
      yield* commit('parent')
      yield* git('checkout', '-b', 'child')
      yield* fs.writeFileString(`${clone}/child.txt`, 'child')
      yield* git('add', '--all')
      yield* commit('child')
      yield* git('checkout', 'main')
      yield* git('merge', '--squash', 'parent')
      yield* commit('parent, squashed')
      yield* git('push', 'origin', 'main', 'child')

      const { evidence } = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
        ...work(origin, 'origin/child'),
        baseline: 'origin/parent'
      })

      expect(evidence?.baseline?.revision).toBe((yield* git('rev-parse', 'main')).trim())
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

  describe('when the base branch renamed a skipped test since the branch began', () => {
    /** Reports the tests `tests.xml` lists, as a suite that skips what its sandbox cannot run. */
    const check = { name: 'test', command: 'cp tests.xml "$KITMAN_RUN_FILES_DIR/junit.xml"' }

    const skipped = (...names: readonly string[]) =>
      `<testsuite>${['runs', ...names]
        .map(name => `<testcase classname="a.test.ts" name="${name}">${name === 'runs' ? '' : '<skipped/>'}</testcase>`)
        .join('')}</testsuite>`

    /** Verifies a branch from before the rename, whose own commit reports `atHead`; it has none when that is left out. */
    const verifyBranch = (atHead?: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin } = yield* forge
        const clone = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-clone-' })
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })
        const git = (...args: readonly string[]) => runCommand('git', ['-C', clone, ...args])

        const commitTests = (tests: string) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${clone}/tests.xml`, tests)
            yield* git('add', '--all')
            yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', 'tests')

            return (yield* git('rev-parse', 'HEAD')).trim()
          })

        yield* runCommand('git', ['clone', origin, clone])
        const branchPoint = yield* commitTests(skipped('starts a VM'))
        yield* commitTests(skipped('starts a VM here'))
        yield* git('push', 'origin', 'main')
        yield* git('checkout', '-b', 'behind', branchPoint)
        yield* fs.writeFileString(`${clone}/change.txt`, 'change')
        const revision = atHead === undefined ? branchPoint : yield* commitTests(atHead)
        yield* git('push', 'origin', 'behind')

        const { evidence } = yield* verificationExecutor({ rootDir, known: () => Effect.succeed([]) })({
          ...work(origin, revision),
          checks: [check]
        })

        return { branchPoint, evidence }
      })

    it.effect('compares the head with where the branch began, so the old name is not new', () =>
      Effect.gen(function* () {
        const { branchPoint, evidence } = yield* verifyBranch(skipped('starts a VM'))

        expect(evidence?.baseline?.revision).toBe(branchPoint)
        expect(testsNotRun(evidence?.head.checks[0]?.tests, evidence?.baseline?.checks[0]?.tests)).toEqual({
          skippedSinceBaseline: [],
          newNotRun: []
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('still reports a skipped test the branch adds', () =>
      Effect.gen(function* () {
        const { evidence } = yield* verifyBranch(skipped('starts a VM', 'stops a VM'))

        expect(testsNotRun(evidence?.head.checks[0]?.tests, evidence?.baseline?.checks[0]?.tests)).toEqual({
          skippedSinceBaseline: [],
          newNotRun: ['a.test.ts > stops a VM']
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('compares a head the base branch already holds with nothing, as it changed nothing', () =>
      Effect.gen(function* () {
        const { branchPoint, evidence } = yield* verifyBranch()

        expect(evidence?.head.revision).toBe(branchPoint)
        expect(evidence?.baseline).toBeUndefined()
        expect(testsNotRun(evidence?.head.checks[0]?.tests, undefined)).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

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
