import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { testDigest, testsNotRun, testsNotRunSince } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { verificationExecutor } from './verification-executor'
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

  it.effect('runs the other new tests when the main test check passed without running that file (KIT-1716)', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const host = yield* withManifest({ 'vitest.sh': runner, [file]: 'totals' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const { evidence } = yield* verificationExecutor({
        rootDir,
        resolveChecks: givenChecks,
        known: () => Effect.succeed([])
      })({
        ...work(host.origin, host.revision),
        checks: [
          {
            name: 'test',
            command: `printf '<testcase classname="other.test.ts" name="other"/>' > "$KITMAN_RUN_FILES_DIR/junit.xml"`,
            fullCommand: 'sh vitest.sh'
          },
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

        return testsNotRun(tests, baseline?.tests, ranAtHead)?.newNotRun ?? []
      })

      expect(head).toMatchObject([
        { name: 'test', status: 'passed' },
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

  it.effect('does not rerun when another check already reported on the new tests', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const calls = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-calls-' })}/count`
      const counting = `echo x >> ${calls}\n${runner}`
      const host = yield* withManifest({ 'vitest.sh': counting, [file]: 'totals' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const { evidence } = yield* verificationExecutor({
        rootDir,
        resolveChecks: givenChecks,
        known: () => Effect.succeed([])
      })({
        ...work(host.origin, host.revision),
        checks: [
          {
            name: 'test',
            command: `sh vitest.sh ${file}`,
            fullCommand: `sh vitest.sh ${file}`
          },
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
      const reproducer = head.find(check => check.name === 'reproducer')
      const reproducerBase = evidence?.baseline?.checks.find(check => check.name === 'reproducer')

      expect(reproducer?.status).toBe('passed')
      expect(testsNotRun(reproducer?.tests, reproducerBase?.tests, ranAtHead)?.newNotRun).toEqual([])
      // test (head; no baseline needed) + reproducer (head + baseline) = 3; no extra unfiltered rerun
      const lines = (yield* fs.readFileString(calls)).trim().split('\n')

      expect(lines).toHaveLength(3)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails the check naming a new test that fails in the unfiltered run', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const failing = `
title=
while [ $# -gt 0 ]; do
  case "$1" in
    -t) title=$2; shift;;
  esac
  shift
done
report() {
  for name in "$@"; do
    printf '<testcase classname="${file}" name="%s">' "$name"
    if ! printf %s "$name" | grep -qE -e "$title"; then
      printf '<skipped/>'
    elif [ "$name" = 'counts tax' ]; then
      printf '<failure/>'
    fi
    printf '</testcase>'
  done > "$KITMAN_RUN_FILES_DIR/junit.xml"
}
if [ -f feature.txt ]; then report 'adds prices' 'counts a refund' 'counts a discount' 'counts tax'; else report 'adds prices'; fi
[ -z "$title" ] && [ -f feature.txt ] && exit 1
exit 0
`

      const host = yield* withManifest({ 'vitest.sh': failing, [file]: 'totals' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const { evidence } = yield* verificationExecutor({
        rootDir,
        resolveChecks: givenChecks,
        known: () => Effect.succeed([])
      })({
        ...work(host.origin, host.revision),
        checks: [
          {
            name: 'reproducer',
            command: `sh vitest.sh ${file} -t 'counts a refund'`,
            suggested: true,
            partOf: 'test'
          }
        ]
      })

      const reproducer = evidence?.head.checks.find(check => check.name === 'reproducer')
      const reproducerBase = evidence?.baseline?.checks.find(check => check.name === 'reproducer')
      const ranAtHead = new Set(reproducer?.tests?.ranDigests ?? [])

      expect(reproducer).toMatchObject({
        name: 'reproducer',
        status: 'failed',
        tests: { failedTests: [`${file} > counts tax`] }
      })
      // Not reported as skipped or as a baseline-run failure in skippedRerun
      expect(reproducer?.tests?.skippedRerun?.failedTests).toBeUndefined()
      expect(testsNotRun(reproducer?.tests, reproducerBase?.tests, ranAtHead)?.newNotRun).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps a new test that is still skipped in the unfiltered run in newNotRun', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const stillSkipped = `
title=
while [ $# -gt 0 ]; do
  case "$1" in
    -t) title=$2; shift;;
  esac
  shift
done
report() {
  for name in "$@"; do
    printf '<testcase classname="${file}" name="%s">' "$name"
    if [ "$name" = 'counts tax' ] || ! printf %s "$name" | grep -qE -e "$title"; then
      printf '<skipped/>'
    fi
    printf '</testcase>'
  done > "$KITMAN_RUN_FILES_DIR/junit.xml"
}
if [ -f feature.txt ]; then report 'adds prices' 'counts a refund' 'counts a discount' 'counts tax'; else report 'adds prices'; fi
`

      const host = yield* withManifest({ 'vitest.sh': stillSkipped, [file]: 'totals' })
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-replica-' })

      const { evidence } = yield* verificationExecutor({
        rootDir,
        resolveChecks: givenChecks,
        known: () => Effect.succeed([])
      })({
        ...work(host.origin, host.revision),
        checks: [
          {
            name: 'reproducer',
            command: `sh vitest.sh ${file} -t 'counts a refund'`,
            suggested: true,
            partOf: 'test'
          }
        ]
      })

      const reproducer = evidence?.head.checks.find(check => check.name === 'reproducer')
      const reproducerBase = evidence?.baseline?.checks.find(check => check.name === 'reproducer')
      const ranAtHead = new Set(reproducer?.tests?.ranDigests ?? [])

      expect(reproducer?.status).toBe('passed')
      expect(testsNotRun(reproducer?.tests, reproducerBase?.tests, ranAtHead)?.newNotRun).toEqual([
        `${file} > counts tax`
      ])
      expect(ranAtHead.has(testDigest(`${file} > counts a discount`))).toBe(true)
      expect(ranAtHead.has(testDigest(`${file} > counts tax`))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
