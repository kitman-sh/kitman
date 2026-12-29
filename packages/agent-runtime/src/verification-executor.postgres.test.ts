import * as BunServices from '@effect/platform-bun/BunServices'
import { decodeJsonString } from '@kitman/core/json'
import { checkTests, testDigest, testsNotRun, type CheckTests } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { type ContainerRunner } from './docker-sandbox'
import type { StartCheckPostgres } from './check-postgres'
import { CheckPostgresUnavailable } from './check-postgres-container'
import { unixSocketsAllowed } from './unix-sockets.test-support'
import { verificationExecutor, type KnownEvidence } from './verification-executor'
import {
  fakeDaemon,
  forge,
  givenChecks,
  junitOf,
  postgresFor,
  repositoryConfig,
  vitestJunitOf,
  withManifest,
  work
} from './verification-executor.test-support'

describe('verificationExecutor', () => {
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
        readonly checkTimeout?: Duration.Input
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
          postgres: fake.postgres,
          ...(options.checkTimeout === undefined ? undefined : { checkTimeout: options.checkTimeout })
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
              tests: { failuresSince: { baselineTree: outcome.evidence?.baseline?.tree, atBaseline: 'failed' } }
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
          expect(outcome.evidence?.head.checks).toMatchObject([
            { tests: { failuresSince: { atBaseline: 'someFailed' } } }
          ])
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

      it.live(
        'runs only the files of its failed tests on the fresh one, and the whole check when they tell of none',
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const runs = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-runs-' })}/runs`
            const failing = { [`${reads} > a`]: 'failed', [`${writes} > b`]: 'passed' } as const
            const changedFiles = 'git diff --name-only "$KITMAN_BASE_REVISION" HEAD'

            /** Notes at the head which files it was asked of after its first run. */
            const checkThat = (reports: Outcomes) => {
              const check = affected({ head: failing, rerun: reports, files: { [`${reads} > a`]: 'passed' } })

              return {
                ...check,
                command: `if test -f feature.txt; then (echo "on $(${changedFiles} | tr '\\n' ' ')") >> '${runs}'; fi\n${check.command}`
              }
            }

            const told = yield* verifyWith(checkThat({ [`${reads} > a`]: 'passed' }), { manifest })

            expect(told.outcome.evidence?.head.checks).toMatchObject([
              {
                name: 'db',
                command: expect.stringContaining('on $('),
                status: 'passed',
                tests: { passed: 2, failed: 0, environmentFailure: { failedTests: [`${reads} > a`] } }
              }
            ])
            expect(told.fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
            expect((yield* fs.readFileString(runs)).trimEnd().split('\n').slice(1)).toEqual([`on ${reads} `.trimEnd()])

            const untold = yield* verifyWith(checkThat({}), { manifest })

            expect(untold.fake.started).toEqual([
              'verification-1',
              'verification-1-baseline',
              'verification-1-rerun-1',
              'verification-1-rerun-1-whole'
            ])
          }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('runs a failure again on a fresh one when the whole check passed at the baseline without a report', () =>
        Effect.gen(function* () {
          const unknown = 'made/unknown.test.ts > a'

          const check = {
            ...affected({ head: { [unknown]: 'failed' }, rerun: { [unknown]: 'passed' } }),
            fullCommand: 'echo whole'
          }

          const { outcome, fake } = yield* verifyWith(check, { manifest })

          expect(outcome.evidence?.baseline?.checks).toMatchObject([{ status: 'passed', outputTail: 'whole\n' }])
          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'passed', tests: { environmentFailure: { failedTests: [unknown] } } }
          ])
          expect(fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('asks the baseline of skipped tests when what Kitman holds of it names no test', () =>
        Effect.gen(function* () {
          const id = `${reads} > a`
          const check = affected({ head: { [id]: 'skipped' }, files: { [id]: 'passed' } })

          const { outcome } = yield* verifyWith(check, {
            manifest,
            known: ({ baselineTree }) => [
              { tree: baselineTree, name: check.name, command: check.fullCommand, passed: true }
            ]
          })

          expect(outcome.evidence?.baseline?.checks).toMatchObject([{ status: 'passed', outputTail: `${reads}\n` }])
          expect(outcome.evidence?.head.checks).toMatchObject([
            {
              tests: {
                skipsSince: {
                  baselineTree: outcome.evidence?.baseline?.tree,
                  skippedSinceBaseline: [id],
                  newNotRun: []
                }
              }
            }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('starts no other fresh one when the files of its failed tests run out of time there', () =>
        Effect.gen(function* () {
          const check = affected({ head: { [`${reads} > a`]: 'failed' }, files: { [`${reads} > a`]: 'passed' } })

          const { outcome, fake } = yield* verifyWith(
            {
              ...check,
              command: `if test -f feature.txt && test "$(git diff --name-only "$KITMAN_BASE_REVISION" HEAD)" = ${reads}; then exec sleep 60; fi\n${check.command}`
            },
            { manifest, checkTimeout: '3 seconds' }
          )

          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'failed', exitCode: 1, tests: { failedTests: [`${reads} > a`] } }
          ])
          expect(fake.started).toEqual(['verification-1', 'verification-1-baseline', 'verification-1-rerun-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('says the tests passed at the baseline when a fresh one fails them too', () =>
        Effect.gen(function* () {
          const { outcome } = yield* verifyWith(
            affected({ head: { [`${reads} > a`]: 'failed' }, files: { [`${reads} > a`]: 'passed' } }),
            { manifest }
          )

          expect(outcome.evidence?.head.checks).toMatchObject([
            { status: 'failed', tests: { failuresSince: { atBaseline: 'passed' } } }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('judges a test new at the head without the whole check at the baseline', () =>
        Effect.gen(function* () {
          const inNewFile = yield* verifyWith(affected({ head: { 'feature.txt > fresh': 'failed' } }), { manifest })

          expect(inNewFile.outcome.evidence?.baseline?.checks).toEqual([])
          expect(inNewFile.outcome.evidence?.head.checks).toMatchObject([
            { status: 'failed', tests: { failuresSince: { atBaseline: 'notAllRan' } } }
          ])
          expect(inNewFile.fake.started).toEqual(['verification-1'])

          const inOldFile = yield* verifyWith(
            affected({ head: { [`${reads} > fresh`]: 'failed' }, files: { [`${reads} > a`]: 'passed' } }),
            { manifest }
          )

          expect(inOldFile.outcome.evidence?.baseline?.checks).toMatchObject([{ outputTail: `${reads}\n` }])
          expect(inOldFile.outcome.evidence?.head.checks).toMatchObject([
            { status: 'failed', tests: { failuresSince: { atBaseline: 'notAllRan' } } }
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
                    failuresSince: { baselineTree, atBaseline: 'failed' }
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
                      failuresSince: { baselineTree: baselineTreeOf(host), atBaseline: 'passed' }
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
              tests: { failuresSince: { baselineTree: moved.outcome.evidence?.baseline?.tree, atBaseline: 'failed' } }
            }
          ])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )
    })

    describe('for a check that ran out of time', () => {
      const report = (cases: string) => `printf '%s' '${cases}' > "$KITMAN_RUN_FILES_DIR/junit.xml"`

      const slow = {
        name: 'db',
        command: `if test -f feature.txt; then echo half; ${report('<testcase classname="a.test.ts" name="passes"/><testcase classname="a.test.ts" name="fails"><failure/></testcase>')}; exec sleep 60; fi`,
        fullCommand: 'echo whole'
      }

      it.live('keeps what it printed and says how far it came, and runs it nowhere again', () =>
        Effect.gen(function* () {
          const { outcome, fake } = yield* verifyWith(slow, { checkTimeout: '3 seconds' })
          const [check] = outcome.evidence?.head.checks ?? []

          expect(check).toMatchObject({
            status: 'failed',
            outputTail: 'half\nTimed out\nTests finished by then: 2 (1 passed, 1 failed, 0 skipped)',
            tests: { failedTests: ['a.test.ts > fails'] }
          })
          expect(check).not.toHaveProperty('exitCode')
          expect(outcome.evidence?.baseline?.checks).toEqual([])
          expect(fake.started).toEqual(['verification-1'])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
      )

      it.live('leaves what Kitman holds of the whole check at the baseline to judge it', () =>
        Effect.gen(function* () {
          const { outcome, fake } = yield* verifyWith(slow, {
            checkTimeout: '3 seconds',
            known: ({ baselineTree }) => [
              {
                tree: baselineTree,
                name: slow.name,
                command: slow.fullCommand,
                passed: true,
                skippedTests: [],
                ranDigests: []
              }
            ]
          })

          expect(outcome.evidence).toMatchObject({ head: { checks: [{ status: 'failed' }] }, baseline: { checks: [] } })
          expect(fake.started).toEqual(['verification-1'])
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
          {
            name: 'db',
            status: 'passed',
            outputTail: expect.stringMatching(/^postgres:\/\/kitman:pw@127\.0\.0\.1:1543[56]\/kitman$/u)
          },
          {
            name: 'db2',
            status: 'passed',
            outputTail: expect.stringMatching(/^postgres:\/\/kitman:pw@127\.0\.0\.1:1543[56]\/kitman$/u)
          }
        ])
        const [db, db2] = outcome.evidence?.head.checks ?? []
        expect(db?.outputTail).not.toBe(db2?.outputTail)
        expect(fake.started.toSorted()).toEqual([
          'verification-1',
          'verification-1-baseline',
          'verification-1-rerun-1',
          'verification-1-rerun-2'
        ])
        expect(fake.stopped.toSorted()).toEqual(fake.started.toSorted())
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
})
