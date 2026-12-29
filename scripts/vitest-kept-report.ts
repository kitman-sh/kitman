// oxlint-disable-next-line effecttsgo/node-builtin-import -- written in one call as each file ends, outside any Effect
import { closeSync, mkdirSync, openSync, renameSync, writeFileSync, writeSync } from 'node:fs'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { dirname } from 'node:path'
import { JUnitReporter, type Reporter, type SerializedError, type TestModule, type Vitest } from 'vitest/node'

const opening = Buffer.from('<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites name="vitest tests">\n')

const closing = Buffer.from('</testsuites>\n')

/** What Vitest's own reporter writes of `modules`. */
const reportOf = (vitest: Vitest, modules: readonly TestModule[], errors: readonly SerializedError[] = []) => {
  const lines: string[] = []
  // The empty name, or a run given `--outputFile` would write it there.
  const reporter = new JUnitReporter({ stdout: true, outputFile: '' })
  const logger = Object.create(vitest.logger, { log: { value: (line: string) => void lines.push(line) } })

  return reporter
    .onInit(Object.create(vitest, { logger: { value: logger } }))
    .then(() => reporter.onTestRunEnd([...modules], [...errors]))
    .then(() => `${lines.join('\n')}\n`)
}

/** What a report has between its opening and closing `testsuites`. */
const suitesOf = (report: string) =>
  Buffer.from(
    report.slice(report.indexOf('\n', report.indexOf('<testsuites')) + 1, report.lastIndexOf('</testsuites>'))
  )

/**
 * Vitest's JUnit report at `file`, whole after every test file. Vitest's own is written once, as the run ends, so a run
 * that is stopped at its time limit would lose every result.
 */
export class KeptJUnitReporter implements Reporter {
  private vitest: Vitest | undefined
  /** Where the next test file's results go: over the closing tag, which follows them again. */
  private end = 0

  constructor(private readonly file: string) {}

  onInit(vitest: Vitest) {
    this.vitest = vitest
    mkdirSync(dirname(this.file), { recursive: true })
  }

  onTestModuleEnd(module: TestModule) {
    return this.vitest === undefined
      ? undefined
      : reportOf(this.vitest, [module]).then(report => this.append(suitesOf(report)))
  }

  /** Replaces it by the report of the whole run, with its totals and the errors no test file owns. */
  onTestRunEnd(modules: readonly TestModule[], errors: readonly SerializedError[]) {
    return this.vitest === undefined
      ? undefined
      : reportOf(this.vitest, modules, errors).then(report => {
          writeFileSync(`${this.file}.partial`, report)
          renameSync(`${this.file}.partial`, this.file)
        })
  }

  /** Writes it all at once, so that a run killed at any time leaves a whole report. */
  private append(suites: Buffer) {
    const opened = openSync(this.file, this.end === 0 ? 'w' : 'r+')
    const added = this.end === 0 ? Buffer.concat([opening, suites]) : suites

    try {
      const bytes = Buffer.concat([added, closing])
      // With `null` for the length, Bun writes at the start.
      let done = 0

      while (done < bytes.byteLength) done += writeSync(opened, bytes, done, bytes.byteLength - done, this.end + done)
    } finally {
      closeSync(opened)
    }

    this.end += added.byteLength
  }
}
