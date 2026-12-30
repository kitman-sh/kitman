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
})
