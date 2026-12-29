import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { testOutcomes } from '../packages/core/src/test-report'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { failedTestsFile, KeptJUnitReporter } from './vitest-kept-report'

const root = `${import.meta.dirname}/..`

/** What only one of the two reports has: when it ran and how long that took. */
const untimed = (report: string) => report.replaceAll(/ (?:timestamp|time)="[^"]*"/gu, '')

/** A Vitest run of `files` whose report is this repository's, or with `stock`, Vitest's own. */
const vitestOf = Effect.fnUntraced(function* (files: Readonly<Record<string, string>>, stock = false) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-kept-report-' })
  const report = `${directory}/${stock ? '.' : 'made'}/vitest-junit.xml`

  yield* fs.symlink(`${root}/node_modules`, `${directory}/node_modules`)
  yield* fs.writeFileString(
    `${directory}/vitest.config.ts`,
    `import { ${KeptJUnitReporter.name} } from '${root}/scripts/vitest-kept-report.ts'
export default { test: {
  fsModuleCachePath: '${directory}/.cache',
  fileParallelism: false,
  sequence: { sequencer: class { shard(files) { return files } sort(files) { return files.toSorted((a, b) => a.moduleId < b.moduleId ? -1 : 1) } } },
  reporters: [${stock ? "['junit', { outputFile: 'vitest-junit.xml' }]" : `new ${KeptJUnitReporter.name}('${report}')`}]
} }
`
  )

  for (const [name, text] of Object.entries(files))
    yield* fs.writeFileString(
      `${directory}/${name}`,
      `import { afterAll, describe, expect, it } from 'vitest'\n${text}`
    )

  // Without what this Vitest set for its own workers.
  const { PATH = '', HOME = '' } = process.env

  const run = yield* spawner.spawn(
    ChildProcess.make('bun', ['--bun', 'vitest', 'run', ...(stock ? [] : [`--outputFile=${directory}/other.xml`])], {
      cwd: directory,
      env: { PATH, HOME },
      extendEnv: false,
      stdout: 'ignore',
      stderr: 'ignore'
    })
  )

  return {
    run,
    report: fs.readFileString(report),
    failed: Effect.option(fs.readFileString(failedTestsFile(report))),
    started: fs.exists(`${directory}/started`)
  }
})

const passes = "it('passes', () => {})"

describe('the JUnit report of a Vitest run', () => {
  it.live('has the results of every file that finished when the run is killed', () =>
    Effect.gen(function* () {
      const { run, report, failed, started } = yield* vitestOf({
        'a.test.ts': `describe('suite', () => { ${passes}; it.skip('skips', () => {}) })`,
        'b.test.ts': "it('fails <&> \\u00E6', () => { expect(1).toBe(2) })",
        'c.test.ts':
          "import { writeFileSync } from 'node:fs'\nit('fails first', () => { expect(1).toBe(2) })\nit('hangs', async () => { writeFileSync('started', ''); await new Promise(() => {}) }, 600_000)"
      })

      yield* started.pipe(Effect.repeat({ until: exists => exists, schedule: Schedule.spaced('50 millis') }))
      yield* failed.pipe(
        Effect.repeat({
          until: tests => Option.exists(tests, text => text.includes('c.test.ts')),
          schedule: Schedule.spaced('50 millis')
        })
      )
      yield* run.kill({ killSignal: 'SIGKILL' })

      const kept = yield* report

      expect([...testOutcomes([kept])]).toEqual([
        ['a.test.ts > suite > passes', 'passed'],
        ['a.test.ts > suite > skips', 'skipped'],
        ['b.test.ts > fails <&> \u00E6', 'failed']
      ])
      expect(yield* failed).toEqual(Option.some('b.test.ts > fails <&> \u00E6\nc.test.ts > fails first\n'))
      expect(kept.match(/<testsuites /gu)).toHaveLength(1)
      expect(kept.endsWith('    </testsuite>\n</testsuites>\n')).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("is Vitest's own once the run ends, with its failed hooks and the errors no test owns", () =>
    Effect.gen(function* () {
      const files = {
        'a.test.ts': `describe('suite', () => { afterAll(() => { throw new Error('hook') }); ${passes} })`,
        'b.test.ts': `${passes}\nvoid Promise.reject(new Error('unowned'))`,
        'c.test.ts': "throw new Error('does not load')"
      }

      const reportOf = (stock: boolean) =>
        Effect.gen(function* () {
          const { run, report, failed } = yield* vitestOf(files, stock)

          expect(yield* run.exitCode).toBe(1)
          expect(yield* failed).toEqual(Option.none())

          return untimed(yield* report)
        })

      const kept = yield* reportOf(false)

      expect(kept).toContain('vitest unhandled errors')
      expect(kept.replaceAll(/kitman-kept-report-\w+/gu, 'DIR')).toEqual(
        (yield* reportOf(true)).replaceAll(/kitman-kept-report-\w+/gu, 'DIR')
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
