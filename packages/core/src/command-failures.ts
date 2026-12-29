import { failedTestOfLine, unprefixedForms } from './test-report'

const maxLineLength = 1_000

// oxlint-disable-next-line no-control-regex -- terminal colours start with ESC
const ansiColours = /\u001B\[[\d;]*m/gu

/** Runners print a passed test's name, which may quote any of the lines below. */
const passedTest = /(?:^|\s)(?:\(pass\)|[✓√])\s/u

/** What parallel, workspace and CI runners put before a command's lines. */
const prefix = String.raw`((?:.*?(?: \||:| >) +)?)`

/** How bun, yarn, pnpm and npm print a command they start. */
const commandStart = new RegExp(String.raw`^${prefix}(?:\$ \S|> \S+@\S+ \S)`, 'u')

/** How bun, yarn, pnpm and npm say that a command failed. */
const commandFailed = [
  String.raw`error: (?:script )?"[^"]+" (?:exited with code [1-9]\d*|was terminated by signal .+)`,
  String.raw`(?:Exited with code [1-9]\d*|Signaled: SIG[A-Z\d]+)`,
  String.raw`error Command failed with (?:exit code [1-9]\d*|signal .+)`,
  String.raw`ELIFECYCLE\s+Command failed.*`,
  String.raw`npm (?:error|ERR!) Lifecycle script .+ failed with error:`
].map(ending => new RegExp(String.raw`^${prefix}\s*${ending}\s*$`, 'u'))

/** What compilers, linters, formatters, coverage thresholds and errors outside any test print. */
const otherErrors = [
  // tsc
  /^(?:\S.*(?:\(\d+,\d+\):|:\d+:\d+ -) )?error TS\d+: /u,
  // tsc, biome, ruff and mypy; oxlint; eslint
  /^Found [1-9]\d* errors?\b/u,
  /^Found \d+ warnings? and [1-9]\d* errors?\b/u,
  /^✖ \d+ problems? \([1-9]\d* errors?,/u,
  // oxfmt and prettier
  /^Format issues found\b/u,
  /^\[warn\] Code style issues found\b/u,
  // rustc, cargo and clippy
  /^error: (?:could not compile|aborting due to)\b/u,
  // go build and go vet
  /^(?:vet: )?\S+\.go:\d+:\d+: /u,
  // vitest, jest and pytest-cov
  /^ERROR: Coverage for /u,
  /\bcoverage threshold for .+ not met\b/u,
  /\bRequired test coverage of .+ not reached\b/u,
  // vitest and bun
  /^⎯+ Unhandled .+⎯+$/u,
  /^Errors\s+[1-9]\d* errors?$/u,
  /^# Unhandled error between tests$/u,
  /^[1-9]\d* errors?$/u
]

/** What a failed check's output has shown so far: the lines that name its failed tests, and whether anything else failed. */
export type SeenFailures = { readonly testLines: readonly string[]; readonly besidesTests: boolean }

export const noFailuresSeen: SeenFailures = { testLines: [], besidesTests: false }

const maxTestLines = 1_000

/**
 * Reads the next `line` of a check's output. A failed command is its tests' when, since the last command started where
 * it prints, one of them was named failed there; any other failed command or error is besides them. A command that fails
 * for a test after a later one passed counts as besides them too, as the output cannot tell the two apart.
 */
export const seeFailures = (seen: SeenFailures, line: string): SeenFailures => {
  if (seen.besidesTests) return seen
  const text = line.slice(0, maxLineLength).replaceAll(ansiColours, '').trimEnd()

  if (passedTest.test(text)) return seen

  const started = commandStart.exec(text)?.[1]

  if (started !== undefined)
    return seen.testLines.length === 0
      ? seen
      : { ...seen, testLines: seen.testLines.filter(named => !named.startsWith(started)) }

  const failed = commandFailed.flatMap(pattern => pattern.exec(text)?.[1] ?? [])[0]

  if (failed !== undefined)
    return seen.testLines.some(named => named.startsWith(failed)) ? seen : { ...seen, besidesTests: true }

  if (unprefixedForms(text).some(form => otherErrors.some(pattern => pattern.test(form))))
    return { ...seen, besidesTests: true }

  return failedTestOfLine(text) === undefined
    ? seen
    : { ...seen, testLines: [...seen.testLines, text].slice(-maxTestLines) }
}
