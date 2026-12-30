import type { Reporter, TestModule, Vitest } from 'vitest/node'
import { realVmTests } from '../apps/cli/real-vm-tests'
import { DEFAULT_FILE_WEIGHT, FILE_DURATION_SECONDS, toRelativePosixPath } from './vitest-shard-sequencer'

/** The most seconds the tests of a file without a recorded time may take: the shards are planned as if they took none. */
export const MAX_UNRECORDED_SECONDS = 15

/** Tests that no shard runs, so their time is not planned. */
const unplanned = new Bun.Glob(`apps/cli/${realVmTests}`)

export type FileTime = {
  /** Repo-relative, as in `FILE_DURATION_SECONDS`. */
  readonly file: string
  /** What its tests and their hooks took. */
  readonly seconds: number
}

/** The lines `FILE_DURATION_SECONDS` lacks for the files of `took` that are too slow to go without one, longest first. */
export const missingTimes = (
  took: readonly FileTime[],
  recorded: Readonly<Record<string, number>> = FILE_DURATION_SECONDS,
  limit = MAX_UNRECORDED_SECONDS
) =>
  took
    .filter(({ file, seconds }) => seconds > limit && !Object.hasOwn(recorded, file) && !unplanned.match(file))
    .toSorted((left, right) => right.seconds - left.seconds)
    .map(({ file, seconds }) => `  '${file}': ${Number((seconds + DEFAULT_FILE_WEIGHT).toFixed(1))},`)

/**
 * Fails a run in which a slow test file has no recorded time, and prints the lines to add. For the CI of a pull
 * request only: the recorded times are GitHub's, and files take longer on a machine that does other work.
 */
export class RecordedTimesReporter implements Reporter {
  private vitest: Vitest | undefined

  constructor(private readonly limit = MAX_UNRECORDED_SECONDS) {}

  onInit(vitest: Vitest) {
    this.vitest = vitest
  }

  onTestRunEnd(modules: readonly TestModule[]) {
    const { vitest } = this

    if (vitest === undefined) return

    const lines = missingTimes(
      modules.map(module => ({
        file: toRelativePosixPath(vitest.config.root, module.moduleId),
        seconds: module.diagnostic().duration / 1000
      })),
      FILE_DURATION_SECONDS,
      this.limit
    )

    if (lines.length === 0) return

    process.exitCode = 1
    vitest.logger.error(
      `\nTest files that take over ${this.limit} s need a recorded time, or CI plans a shard that is too long. Add to FILE_DURATION_SECONDS in scripts/vitest-shard-sequencer.ts:\n\n${lines.join('\n')}\n`
    )
  }
}
