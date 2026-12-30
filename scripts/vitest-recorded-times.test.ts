import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { missingTimes, RecordedTimesReporter } from './vitest-recorded-times'

const root = `${import.meta.dirname}/..`

/** Runs one file whose test takes 300 ms, where a file without a recorded time may take `limit` seconds. */
const runWithLimit = Effect.fnUntraced(function* (limit: number) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-recorded-times-' })

  yield* fs.symlink(`${root}/node_modules`, `${directory}/node_modules`)
  yield* fs.writeFileString(
    `${directory}/vitest.config.ts`,
    `import { ${RecordedTimesReporter.name} } from '${root}/scripts/vitest-recorded-times.ts'
export default { test: {
  fsModuleCachePath: '${directory}/.cache',
  reporters: ['default', new ${RecordedTimesReporter.name}(${limit})]
} }
`
  )
  yield* fs.writeFileString(
    `${directory}/new.test.ts`,
    "import { it } from 'vitest'\nit('waits', () => new Promise(done => setTimeout(done, 300)))"
  )

  // Without what this Vitest set for its own workers.
  const { PATH = '', HOME = '' } = process.env

  const run = yield* spawner.spawn(
    ChildProcess.make('bun', ['--bun', 'vitest', 'run'], {
      cwd: directory,
      env: { PATH, HOME },
      extendEnv: false,
      stdout: 'ignore',
      stderr: 'pipe'
    })
  )

  const [stderr, exitCode] = yield* Effect.all([run.stderr.pipe(Stream.decodeText(), Stream.mkString), run.exitCode], {
    concurrency: 2
  })

  return { stderr, exitCode }
})

describe('the recorded times of test files', () => {
  it('lack a slow new file, and neither a fast one, a recorded one nor a real-VM test', () => {
    const recorded = { 'apps/api/src/recorded.test.ts': 20 }

    expect(
      missingTimes(
        [
          { file: 'apps/api/src/fast.test.ts', seconds: 15 },
          { file: 'apps/api/src/slow.test.ts', seconds: 15.04 },
          { file: 'apps/api/src/recorded.test.ts', seconds: 90 },
          { file: 'apps/cli/src/environments-joining.test.ts', seconds: 90 },
          { file: 'apps/cli/src/slower.test.ts', seconds: 70 }
        ],
        recorded
      )
    ).toEqual(["  'apps/cli/src/slower.test.ts': 72.6,", "  'apps/api/src/slow.test.ts': 17.6,"])
  })

  it.live('fail a run whose tests pass when one is missing, naming the line to add', () =>
    Effect.gen(function* () {
      const slow = yield* runWithLimit(0.2)

      expect(slow.exitCode).toBe(1)
      expect(slow.stderr).toMatch(
        /FILE_DURATION_SECONDS in scripts\/vitest-shard-sequencer\.ts:\n\n {2}'new\.test\.ts': \d+(?:\.\d)?,/u
      )

      const fast = yield* runWithLimit(15)

      expect(fast.stderr).not.toContain('FILE_DURATION_SECONDS')
      expect(fast.exitCode).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
