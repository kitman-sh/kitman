import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { testDigest, testsNotRun, testsNotRunSince, type SelectedCheck } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { verificationExecutor, type KnownEvidence } from './verification-executor'
import { givenChecks, withManifest, work } from './verification-executor.test-support'

const file = 'pkg/totals.test.ts'

/**
 * Stands in for vitest, whose file has three more tests at the head. `-t` skips the tests it does not match, and
 * `--affected` finishes in time only when `file` is all that changed.
 */
const runner = `
title= named=
while [ $# -gt 0 ]; do
  case "$1" in
    -t) title=$2; shift;;
    --affected) named=$(git diff --name-only "$KITMAN_BASE_REVISION" HEAD);;
    *) named=$1;;
  esac
  shift
done
[ "$named" = ${file} ] || exec sleep 60
report() {
  for name in "$@"; do
    printf '<testcase classname="${file}" name="%s">' "$name"
    printf %s "$name" | grep -qE -e "$title" || printf '<skipped/>'
    printf '</testcase>'
  done > "$KITMAN_RUN_FILES_DIR/junit.xml"
}
if [ -f feature.txt ]; then report 'adds prices' 'counts a refund' 'counts a discount' 'counts tax'; else report 'adds prices'; fi
`

/**
 * Stands in for vitest, noting each run in `log`. `--affected` passes without a report unless `file` is all that
 * changed; 'counts tax' then fails and 'counts later' is skipped.
 */
const leavingRunner = (log: string) => `
title= named=
while [ $# -gt 0 ]; do
  case "$1" in
    -t) title=$2; shift;;
    --affected) named=$(git diff --name-only "$KITMAN_BASE_REVISION" HEAD);;
    *) named=$1;;
  esac
  shift
done
echo "\${title:-affected} on" $named >> ${log}
[ "$named" = ${file} ] || exit 0
[ -f feature.txt ] || set -- 'adds prices'
[ ! -f feature.txt ] || set -- 'adds prices' 'counts a refund' 'counts a discount' 'counts tax' 'counts later'
status=0
for name in "$@"; do
  body=
  if ! printf %s "$name" | grep -qE -e "$title" || [ "$name" = 'counts later' ]; then body='<skipped/>'
  elif [ "$name" = 'counts tax' ]; then body='<failure/>'; status=1
  fi
  printf '<testcase classname="${file}" name="%s">%s</testcase>' "$name" "$body"
done > "$KITMAN_RUN_FILES_DIR/junit.xml"
exit $status
`

const affectedTest = { name: 'test', command: 'sh vitest.sh --affected', fullCommand: 'sh vitest.sh' }

const lint = { name: 'lint', command: 'true', fullCommand: 'true' }

const reproducer = { name: 'reproducer', command: `sh vitest.sh ${file} -t 'counts a refund'`, suggested: true }

const id = (name: string) => `${file} > ${name}`

/** Verifies a head whose `file` gained four tests with `checks`, and again while Kitman holds what that found. */
const verifiedTwice = (checks: readonly SelectedCheck[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const log = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-log-' })}/runs`
    const host = yield* withManifest({ 'vitest.sh': leavingRunner(log), [file]: 'totals' })
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

    const verify = (known: readonly KnownEvidence[]) =>
      verificationExecutor({ rootDir, resolveChecks: givenChecks, known: () => Effect.succeed(known) })({
        ...work(host.origin, host.revision),
        checks
      })

    const first = yield* verify([])
    const runs = (yield* fs.readFileString(log)).trim().split('\n')

    const held = [first.evidence?.head, first.evidence?.baseline].flatMap(at =>
      (at?.checks ?? []).map((evidence): KnownEvidence => ({
        tree: at?.tree ?? '',
        name: evidence.name,
        command: evidence.command,
        passed: evidence.status === 'passed',
        ...(evidence.tests === undefined || evidence.tests.reports === 0
          ? undefined
          : { skippedTests: evidence.tests.skippedTests, ranDigests: evidence.tests.ranDigests, evidence })
      }))
    )

    const again = yield* verify(held)
    const runsAgain = (yield* fs.readFileString(log)).trim().split('\n').slice(runs.length)

    return { head: first.evidence?.head.checks ?? [], runs, headAgain: again.evidence?.head.checks, runsAgain }
  })

describe('a check that runs one test by name (KIT-1659)', () => {
  it.live('has the other new tests of its file run when the full test check times out', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* withManifest({ 'vitest.sh': runner, [file]: 'totals' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const { evidence } = yield* verificationExecutor({
        rootDir,
        resolveChecks: givenChecks,
        known: () => Effect.succeed([]),
        checkTimeout: '3 seconds'
      })({
        ...work(host.origin, host.revision),
        checks: [
          { name: 'test', command: 'sh vitest.sh --affected', fullCommand: 'sh vitest.sh' },
          {
            name: 'reproducer',
            command: `sh vitest.sh ${file} -t 'counts a refund'`,
            suggested: true,
            partOf: 'test'
          }
        ]
      })

      const head = evidence?.head.checks ?? []
      const ranAtHead = new Set(head.flatMap(check => check.tests?.ranDigests ?? []))

      const newNotRun = head.flatMap(({ name, tests }) => {
        const baseline = evidence?.baseline?.checks.find(check => check.name === name)

        const notRun =
          testsNotRun(tests, baseline?.tests, ranAtHead) ?? testsNotRunSince(tests, host.baselineTree, ranAtHead)

        return notRun?.newNotRun ?? []
      })

      expect(head).toMatchObject([
        { name: 'test', status: 'failed', outputTail: expect.stringContaining('Timed out') },
        { name: 'reproducer', status: 'passed' }
      ])
      expect(newNotRun).toEqual([])
      expect([...ranAtHead]).toEqual(
        expect.arrayContaining(
          ['counts a refund', 'counts a discount', 'counts tax'].map(name => testDigest(`${file} > ${name}`))
        )
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('has them run when the test check passed without their file, and says which failed or were skipped', () =>
    Effect.gen(function* () {
      const { head, runs, headAgain, runsAgain } = yield* verifiedTwice([
        lint,
        affectedTest,
        { ...reproducer, partOf: 'test' }
      ])

      const found = head.find(check => check.name === 'reproducer')

      expect(found).toMatchObject({
        status: 'passed',
        tests: {
          passed: 2,
          skipped: 3,
          skippedTests: [id('adds prices'), id('counts later'), id('counts tax')],
          skippedRerun: { skippedTests: [id('counts later')], failedTests: [id('counts tax')] }
        }
      })
      expect(found?.tests?.ranDigests.toSorted()).toEqual(
        [testDigest(id('counts a refund')), testDigest(id('counts a discount'))].toSorted()
      )
      expect(runs.filter(run => run === `affected on ${file}`)).toHaveLength(1)

      expect(headAgain).toEqual([])
      expect(runsAgain).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('tries each check that can run files when the one that skipped them names none', () =>
    Effect.gen(function* () {
      const { head } = yield* verifiedTwice([lint, affectedTest, reproducer])

      expect(head.find(check => check.name === 'reproducer')?.tests?.skippedRerun).toEqual({
        skippedTests: [id('counts later')],
        failedTests: [id('counts tax')]
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves them skipped when no check can run files alone', () =>
    Effect.gen(function* () {
      const { head, runs } = yield* verifiedTwice([{ name: 'test', command: 'true' }, reproducer])

      expect(head.find(check => check.name === 'reproducer')?.tests).toMatchObject({ passed: 1, skipped: 4 })
      expect(runs).toEqual([`counts a refund on ${file}`, `counts a refund on ${file}`])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
