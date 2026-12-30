import * as Schema from 'effect/Schema'
import { redactCredentials } from './redaction'

/** A check's file in `KITMAN_RUN_FILES_DIR` that Kitman reads as a JUnit XML test report. */
export const isTestReportName = (name: string) => /junit.*\.xml$/iu.test(name)

const maxSkippedTests = 10_000

const maxRanDigests = 100_000

const TestId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000))

/** The most failed tests evidence names; a list this long may leave some out. */
export const maxFailedTests = 50

const maxFailedTestLength = 300

const FailedTests = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maxFailedTestLength))
).check(Schema.isMaxLength(maxFailedTests))

/**
 * What a run again on a fresh service showed of a check's failure at the head: the first run's failed tests that passed
 * there failed for the environment, not the change. The run again is the check's evidence; the first's exit code and
 * output end are kept here.
 */
export const EnvironmentFailure = Schema.Struct({
  failedTests: Schema.optionalKey(FailedTests),
  exitCode: Schema.optionalKey(Schema.Int),
  outputTail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(8000))),
  /** Failed only on the fresh service, having passed on the first run, so not charged to the change. */
  retryFailedTests: Schema.optionalKey(FailedTests)
})

export type EnvironmentFailure = typeof EnvironmentFailure.Type

/**
 * What a rerun on a fresh service found for tests that skipped on the head after running on the baseline: any it still
 * skipped, any it failed, or `rerunFailed` when the rerun could not run them. Left out when every skipped test ran and
 * passed on the rerun.
 */
export const SkippedRerun = Schema.Struct({
  skippedTests: Schema.optionalKey(Schema.Array(TestId).check(Schema.isMaxLength(maxSkippedTests))),
  failedTests: Schema.optionalKey(FailedTests),
  rerunFailed: Schema.optionalKey(Schema.Boolean)
})

export type SkippedRerun = typeof SkippedRerun.Type

const SkippedTestIds = Schema.Array(TestId).check(Schema.isMaxLength(maxSkippedTests))

/**
 * How the head's skipped tests compare with the baseline `baselineTree`, when its Runner asked that only of the files
 * that hold them, so no evidence of the whole check there says it.
 */
export const SkipsSince = Schema.Struct({
  baselineTree: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  skippedSinceBaseline: SkippedTestIds,
  newNotRun: SkippedTestIds
})

export type SkipsSince = typeof SkipsSince.Type

/**
 * How the head's failed tests compare with the baseline `baselineTree`, when its Runner asked that only of the files
 * that hold them.
 */
export const FailuresSince = Schema.Struct({
  baselineTree: SkipsSince.fields.baselineTree,
  /**
   * `failed` or `passed` when each of them did there, `someFailed` when only some failed, and `notAllRan` when none
   * failed but one is new at the head, or was skipped there.
   */
  atBaseline: Schema.Literals(['failed', 'passed', 'someFailed', 'notAllRan'])
})

export type FailuresSince = typeof FailuresSince.Type

/** What a check's JUnit reports say about its tests at one tree. */
export const CheckTests = Schema.Struct({
  /** How many reports were read; none means the check left no report, so nothing is known of its tests. */
  reports: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  passed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  failed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  skipped: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The ids of the skipped tests, as `file > suite > name`; the first `maxSkippedTests` when there are more. */
  skippedTests: Schema.Array(TestId).check(Schema.isMaxLength(maxSkippedTests)),
  /** `testDigest` of each test that ran, so another tree's skips can be told new from dropped. */
  ranDigests: Schema.Array(Schema.String.check(Schema.isMaxLength(16))).check(Schema.isMaxLength(maxRanDigests)),
  /** The failed tests its reports and its output name, the first `maxFailedTests`; left out when they name none. */
  failedTests: Schema.optionalKey(FailedTests),
  /** Every failed test, or a hook of it, ran past its time limit, and nothing else in the check was seen to fail. */
  timedOut: Schema.optionalKey(Schema.Literal(true)),
  environmentFailure: Schema.optionalKey(EnvironmentFailure),
  /** What a rerun found for tests that skipped on the head after running on the baseline. */
  skippedRerun: Schema.optionalKey(SkippedRerun),
  skipsSince: Schema.optionalKey(SkipsSince),
  failuresSince: Schema.optionalKey(FailuresSince),
  /** Evidence a run again on a fresh service settled; a failure without it runs again at a head whose baseline passes. */
  environmentJudged: Schema.optionalKey(Schema.Boolean)
})

export type CheckTests = typeof CheckTests.Type

type TestCase = { readonly id: string; readonly status: 'passed' | 'failed' | 'skipped' }

const entities = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"]
])

const codePoint = (whole: string, value: number) => (value <= 0x10ffff ? String.fromCodePoint(value) : whole)

const decoded = (text: string) =>
  text.replaceAll(/&(#x[\da-f]+|#\d+|\w+);/giu, (whole, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X'))
      return codePoint(whole, Number.parseInt(entity.slice(2), 16))

    if (entity.startsWith('#')) return codePoint(whole, Number(entity.slice(1)))

    return entities.get(entity) ?? whole
  })

const attribute = (attributes: string, name: string) => {
  const found = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'u').exec(attributes)

  return found === null ? undefined : decoded(found[1] ?? found[2] ?? '')
}

const testCaseElements = (xml: string) =>
  [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/gu)].map(([, attributes = '', body = '']) => ({
    attributes,
    body
  }))

/** Each `<testcase>` of a JUnit XML report, as vitest's and `bun test`'s junit reporters write them. */
export const junitTestCases = (xml: string): readonly TestCase[] =>
  testCaseElements(xml).map(({ attributes, body }) => {
    const id = [attribute(attributes, 'file'), attribute(attributes, 'classname'), attribute(attributes, 'name')]
      .filter(part => part !== undefined && part !== '')
      .join(' > ')

    return {
      id: id.slice(0, 1_000) || '(unnamed test)',
      status: /<(?:failure|error)\b/u.test(body) ? 'failed' : /<skipped\b/u.test(body) ? 'skipped' : 'passed'
    }
  })

/** Whether every failure in a JUnit XML report is a test or hook that vitest or bun stopped at its time limit. */
const failsOnlyOnTime = (xml: string) =>
  testCaseElements(xml)
    .flatMap(({ body }) => [...body.matchAll(/<(?:failure|error)\b([^>]*)>/gu)])
    .every(([, attributes = '']) => /^(?:test|hook) timed out\b/iu.test(attribute(attributes, 'message') ?? ''))

const fnv1a = (text: string, seed: number) => {
  let hash = seed

  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }

  return hash.toString(16).padStart(8, '0')
}

export const testDigest = (id: string) => `${fnv1a(id, 0x811c9dc5)}${fnv1a(id, 0x050c5d1f)}`

const escapedTestId = '\\'

/**
 * `id` as Postgres can store it, told apart from every other id. One holding NUL or a lone surrogate, or starting with a
 * backslash, gets a leading backslash, its backslashes doubled, and NUL and lone surrogates written as `\\uXXXX`.
 */
export const storableTestId = (id: string) =>
  id.startsWith(escapedTestId) || /\0|\p{Cs}/u.test(id)
    ? escapedTestId +
      id.replaceAll(/\\|\0|\p{Cs}/gu, found =>
        found === '\\' ? '\\\\' : `\\u${found.charCodeAt(0).toString(16).padStart(4, '0')}`
      )
    : id

/** The test id `storableTestId` was given. */
export const reportedTestId = (stored: string) =>
  stored.startsWith(escapedTestId)
    ? stored
        .slice(escapedTestId.length)
        .replaceAll(/\\(\\|u[\da-f]{4})/gu, (_, escape: string) =>
          escape === '\\' ? '\\' : String.fromCharCode(Number.parseInt(escape.slice(1), 16))
        )
    : stored

/** What a task runner puts before each line of a script's output: `script | `, or `package script: `. */
const scriptPrefix = /^(?:[^|]{1,300} \| |\S+ [\w:.-]+: )/u

/** How each test runner names a failed test in its output. `s` lets `.` reach the line's end past a U+2028. */
const failedTestLines = [
  // bun test
  /^\(fail\) (.+?)(?: \[[\d.]+ ?m?s\])?$/su,
  // jest
  /^● (?=.+? › .)(.+)$/su,
  // pytest, whose parameters may hold ' - '
  /^FAILED (\S+?::(?:[^[]+?(?:\[.*?\])?|.+?))(?: - .*)?$/su,
  // go test
  /^--- FAIL: (\S+)/u,
  // cargo test
  /^test (.+) \.\.\. FAILED$/su,
  // TAP, whose TODO tests may fail
  /^not ok \d+ (?:- )?(?!.*# (?:TODO|SKIP)\b)(.+)$/isu
]

/** The time TAP gives after a test's name, and the brace that opens its subtests. */
const tapTime = / # (?:time=|duration_ms )[\d.]+ ?(?:m?s)?(?: \{)?$/iu

const failedFileStart = String.raw`FAIL +(?:\|[^|]+\| *)?(?! )(?!\S*:\/\/)`

/** What may follow a path in a vitest line: the test's suites and name, or the file's path again. */
const afterPath = String.raw` > | \[ `

/**
 * A path is a word with an extension, one with a `/`, or words up to an extension. Words with nothing after them may be
 * prose, so their first holds a `/` or they end in a name jest gives a test file. jest's may follow its project's name.
 */
const failedFilePaths = [
  String.raw`\S*\.[A-Za-z]\w*(?=[\s:]|$)`,
  String.raw`(?=\S*[A-Za-z])(?=\S*\/)\S+(?=${afterPath}|$)`,
  String.raw`(?:(?!${afterPath}).)*\.[A-Za-z]\w*(?=${afterPath})`,
  String.raw`(?=\S*\/)(?:(?!${afterPath}).)*\.[A-Za-z]\w*$`,
  String.raw`(?=.*(?:\.(?:test|spec)\.|\b__tests__\/))(?:(?!${afterPath}).)*\.[cm]?[jt]sx?$`
]

/** How vitest names a failed test or file, and jest a failed file. */
const failedFileLine = new RegExp(`^${failedFileStart}((?:${failedFilePaths.join('|')}).*)$`, 'su')

/** What jest prints after a failed file that was slow, or whose memory it logs. */
const jestFileStats = /^((?:(?! > ).)*) \((?:[\d.]+ m?s(?:, \d+ MB heap size)?|\d+ MB heap size)\)$/su

/** Whether `path` is `file`, or its path from a directory below or beside. */
const isPathOf = (file: string, path: string) => `/${file}`.endsWith(`/${path.replace(/^(?:\.\.\/)+/u, '')}`)

/** vitest names a file that fails to import as `path [ path from the root ]`. */
const withoutRepeatedPath = (name: string) =>
  (name.endsWith(' ]') ? [...name.matchAll(/ \[ /gu)] : [])
    .map(({ index }) => name.slice(0, index))
    .find(path => isPathOf(name.slice(path.length + 3, -2), path)) ?? name

/** The labels vitest and jest print after FAIL, padded: a coloured project's, and a merged report's. */
const paddedLabels = /^FAIL {2}(?:\|[^|]+\| )?(?: \S+(?: \S+)* {2})+/u

const failedFileTest = (text: string) => {
  const name = failedFileLine.exec(text.replace(paddedLabels, 'FAIL ').replace(jestFileStats, '$1'))?.[1]

  return name === undefined ? undefined : withoutRepeatedPath(name)
}

const maxLineLength = 1_000

// oxlint-disable-next-line no-control-regex -- terminal colours start with ESC
const ansiColours = /\u001B\[[\d;]*m/gu

/** `line` trimmed, as printed and without the one or two prefixes task runners may have put before it. */
export const unprefixedForms = (line: string): readonly string[] => {
  const unprefixed = line.replace(scriptPrefix, '')

  return [line, unprefixed, unprefixed.replace(scriptPrefix, '')].map(text => text.trim())
}

/** The failed test a line of a check's output names, as vitest, bun, jest, pytest, go, cargo and TAP print it. */
export const failedTestOfLine = (line: string): string | undefined => {
  const printed = line.slice(0, maxLineLength).replaceAll(ansiColours, '')

  return unprefixedForms(printed)
    .flatMap(text => [
      failedFileTest(text),
      ...failedTestLines.map(pattern => pattern.exec(text)?.[1]?.replace(tapTime, '').trim())
    ])
    .find(name => name !== undefined && name !== '')
}

type NamedTest = { readonly name: string; readonly file: string; readonly path: string }

const namedTest = (name: string): NamedTest => {
  const at = name.indexOf(' > ')

  return at === -1 ? { name, file: name, path: '' } : { name, file: name.slice(0, at), path: name.slice(at + 3) }
}

/** vitest reports a file that fails to import as a test named by the file's path. */
const reportedTest = (name: string): NamedTest => {
  const test = namedTest(name)

  return test.path !== '' && isPathOf(test.file, test.path) ? namedTest(test.file) : test
}

const byPath = (tests: readonly NamedTest[]) => {
  const grouped = new Map<string, NamedTest[]>()

  for (const test of tests) {
    const found = grouped.get(test.path)

    if (found === undefined) grouped.set(test.path, [test])
    else found.push(test)
  }

  return grouped
}

/** Whether `tests` hold `test`, where one's file may be its workspace's path and the other's the root's. */
const holds = (tests: ReadonlyMap<string, readonly NamedTest[]>, test: NamedTest) =>
  (tests.get(test.path) ?? []).some(({ file }) => isPathOf(file, test.file) || isPathOf(test.file, file))

const attempt = String.raw`(?:\d+ times in )?(?:initial run|\d+[a-z]{2} (?:retry(?: of \d+[a-z]{2} repeat)?|repeat))`

/** What vitest prints after the name of a test it retried or repeated. */
const vitestAttempts = new RegExp(String.raw` \(${attempt}(?:, ${attempt})*\)$`, 'u')

/** What vitest prints after the name of a test that met one error many times, as a test's own name may also end. */
const vitestTimes = / \(\d+ times\)$/u

/** A printed test by its own name, which may itself end as vitest's attempts do. */
const printedTest = (reports: ReadonlyMap<string, readonly NamedTest[]>) => (name: string) => {
  const whole = namedTest(name)
  const attempted = /[./]/u.test(whole.file) ? namedTest(name.replace(vitestAttempts, '')) : whole

  return [whole, attempted, namedTest(name.replace(vitestTimes, ''))].find(test => holds(reports, test)) ?? attempted
}

/** `test` named without its file; bun reports a test's suites innermost first. */
const namesWithoutFile = ({ path }: NamedTest) => {
  const parts = path.split(' > ')

  return [path, [...parts.slice(0, -1).reverse(), ...parts.slice(-1)].join(' > ')]
}

const spaced = (name: string) => name.replaceAll(/ [>›] /gu, ' ')

/** `test` as jest or pytest print it, by `printedForm`; jest-junit by default reports the whole name twice over. */
const reportedForms = ({ name, path }: NamedTest) =>
  [name, path]
    .map(text => [text, namedTest(text)] as const)
    .map(([text, test]) => (test.file === test.path ? test.file : text))
    .flatMap(text => [spaced(text), text.replace(' > ', '.')])

/** jest splits a name by ' › ', and pytest starts one with its file, where their reports use spaces and the module. */
const printedForm = (name: string) => {
  if (name.includes(' › ')) return spaced(name)
  const [, file, names, rest] = /^(\S+?)\.py::([^[]*)(.*)$/su.exec(name) ?? []

  return file === undefined || names === undefined
    ? undefined
    : `${file.replaceAll('/', '.')}.${names.replaceAll('::', '.')}${rest ?? ''}`
}

const unreportedPrints = (reported: readonly string[], printed: readonly string[]) => {
  const reports = [...new Set(reported)].map(reportedTest)
  const reportsByPath = byPath(reports)
  const prints = [...new Set(printed)].map(printedTest(reportsByPath))
  const printsByPath = byPath(prints)

  const unprinted = reports.filter(test => !holds(printsByPath, test))
  const namedWithoutFile = new Set(unprinted.flatMap(namesWithoutFile))
  const namedInForm = new Set<string | undefined>(unprinted.flatMap(reportedForms))

  const unreported = prints.filter(
    test => !holds(reportsByPath, test) && !namedWithoutFile.has(test.name) && !namedInForm.has(printedForm(test.name))
  )

  return { reports, unreported }
}

/** The `printed` failed tests that name none of the `reported` tests, as `failedTestsOf` tells them apart. */
export const printedNotReported = (reported: readonly string[], printed: readonly string[]): readonly string[] =>
  unreportedPrints(reported, printed).unreported.map(test => test.name)

const absolutePath = /^(?:[A-Za-z]:)?[\\/]/u

const segments = (path: string) => path.split(/[\\/]/u)

/** Whether two absolute paths are one file of two checkouts, whose directories differ in one segment. */
const isFileOfOtherCheckout = (one: string, other: string) => {
  if (![one, other].every(file => absolutePath.test(file) && /\.\w+$/u.test(file))) return false
  const [these, those] = [segments(one), segments(other)]
  const root = these.findIndex((segment, index) => segment !== those[index])

  return root !== -1 && root < these.length - 1 && these.slice(root + 1).join('/') === those.slice(root + 1).join('/')
}

/** What a run may put in a test's name that another run would not: a path of its machine, an id, a time or a port. */
const perRunValues = [
  /(?:file:\/\/)?(?<![\w.])\/(?:tmp|var|private|home|Users|root|run|dev\/shm|mnt|opt|work|workspace)\/[^\s'"`()[\],]+/gu,
  /\b[A-Za-z]:[\\/][^\s'"`()[\],]+/gu,
  /\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/giu,
  /\b\d{4}-\d\d-\d\d(?:[T ][\d:.]+(?:Z|[+-]\d\d:?\d\d)?)?/gu,
  /\b\d+\.\d+ ?m?s\b|(?<=[([])\d+ ?m?s(?=[)\]])/gu,
  /\b(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[\dA-Za-z]{7,}\b/gu,
  /\b\d{4,}\b/gu
]

const leadingDirectories = /^(?:[A-Za-z]:)?[\\/](?:[^\\/[\]]+[\\/])+/u

const withoutPerRunValues = (name: string) =>
  perRunValues.reduce((text, value) => text.replaceAll(value, '…'), name.replace(leadingDirectories, ''))

/** Whether one of two names was cut at the length kept, and the other may be the same test's. */
const mayBeCut = (one: string, other: string) => {
  const [these, those] = [namedTest(one).path, namedTest(other).path]

  return (
    (one.length >= maxFailedTestLength && those.startsWith(these)) ||
    (other.length >= maxFailedTestLength && these.startsWith(those))
  )
}

/**
 * Whether two runs of a check, each in its own checkout, name the same failed test. Undefined when the names cannot tell:
 * they differ only in what may change between runs, or one was cut.
 */
export const isSameFailedTest = (one: string, other: string): boolean | undefined => {
  const [first, again] = [one.replace(tapTime, ''), other.replace(tapTime, '')]

  if (printedNotReported([first], [again]).length === 0 || printedNotReported([again], [first]).length === 0)
    return true
  const [these, those] = [namedTest(first), namedTest(again)]

  if (these.path !== '' && these.path === those.path && isFileOfOtherCheckout(these.file, those.file)) return true

  return withoutPerRunValues(first) === withoutPerRunValues(again) || mayBeCut(one, other) ? undefined : false
}

/**
 * The failed tests a check's JUnit reports and its output name, each once, with credentials redacted; a reported name is
 * kept over a printed one. A printed name with no file, or as jest or pytest print it, is a reported test's only if the
 * output names that test no other way.
 */
export const failedTestsOf = (reported: readonly string[], printed: readonly string[]): readonly string[] => {
  const { reports, unreported } = unreportedPrints(reported, printed)
  const named = new Set<string>()

  for (const { name } of [...reports, ...unreported]) {
    if (named.size === maxFailedTests) break
    named.add(redactCredentials(name).slice(0, maxFailedTestLength))
  }

  return [...named]
}

const withSkippedIds = (tests: CheckTests, as: (id: string) => string): CheckTests => ({
  ...tests,
  skippedTests: tests.skippedTests.map(as),
  ...(tests.skippedRerun?.skippedTests === undefined
    ? undefined
    : { skippedRerun: { ...tests.skippedRerun, skippedTests: tests.skippedRerun.skippedTests.map(as) } }),
  ...(tests.skipsSince === undefined
    ? undefined
    : {
        skipsSince: {
          ...tests.skipsSince,
          skippedSinceBaseline: tests.skipsSince.skippedSinceBaseline.map(as),
          newNotRun: tests.skipsSince.newNotRun.map(as)
        }
      })
})

/** `tests` with each skipped test's id made storable; its digests are of the ids as reported. */
export const storableTests = (tests: CheckTests): CheckTests => withSkippedIds(tests, storableTestId)

/** `tests` with each skipped test's id as reported, undoing `storableTests`. */
export const reportedTests = (tests: CheckTests): CheckTests => withSkippedIds(tests, reportedTestId)

/** Each test of a check's JUnit reports by its full id; a test reported twice counts once, failed over skipped over passed. */
export const testOutcomes = (reports: readonly string[]): ReadonlyMap<string, TestCase['status']> => {
  const rank = { passed: 0, skipped: 1, failed: 2 } as const
  const tests = new Map<string, TestCase['status']>()

  for (const found of reports.flatMap(junitTestCases)) {
    const before = tests.get(found.id)

    if (before === undefined || rank[found.status] > rank[before]) tests.set(found.id, found.status)
  }

  return tests
}

/**
 * A check's tests from the JUnit reports it left; a test reported twice counts once, failed over skipped over passed.
 * `printed` are the failed tests its output names, and `failedBesidesTests` says it shows something else failing.
 */
export const checkTests = (
  reports: readonly string[],
  printed: readonly string[] = [],
  failedBesidesTests = false
): CheckTests => {
  const tests = testOutcomes(reports)
  const of = (status: TestCase['status']) => [...tests].flatMap(([id, is]) => (is === status ? [id] : []))
  const skipped = of('skipped').sort()
  const failed = of('failed')
  const failedTests = failedTestsOf(failed, printed)

  const timedOut =
    !failedBesidesTests &&
    failed.length > 0 &&
    reports.every(failsOnlyOnTime) &&
    printedNotReported(failed, printed).length === 0

  return {
    reports: reports.length,
    passed: of('passed').length,
    failed: failed.length,
    skipped: skipped.length,
    skippedTests: skipped.slice(0, maxSkippedTests),
    ranDigests: [...of('passed'), ...failed].map(testDigest).sort().slice(0, maxRanDigests),
    ...(failedTests.length === 0 ? undefined : { failedTests }),
    ...(timedOut ? { timedOut } : undefined)
  }
}

/** What vitest, bun, jest, pytest, go and cargo print when a run collected no test or none ran. */
const noTestsRan = [
  /^\s*Tests\s+no tests\b/mu,
  /No test files found/u,
  /^Ran 0 tests\b/mu,
  /^# Unhandled error between tests$/mu,
  /did not match any test files/u,
  /^Test filter .* had no matches/mu,
  /\bmatched 0 tests\b/u,
  /No tests found/u,
  /\bno tests ran\b/u,
  /errors? during collection/u,
  /no tests to run/u,
  /^running 0 tests$/mu
]

/** What bun, vitest, jest, pytest, cargo and go print for tests that passed. */
const testsPassed = [
  /^\s*[1-9]\d* pass$/mu,
  /\b[1-9]\d* passed\b/u,
  /^--- PASS/mu,
  /^ok\s+\S+\s+(?:[\d.]+s|\(cached\))\s*$/mu
]

/** vitest names a test file that failed to load by its path alone. */
const isFileName = (name: string) => /^\S+\.\w+$/u.test(name)

/**
 * A run that ran no test: its reports hold none that ran, or its output says none ran, shows no test passing and names no
 * failed test but a file that failed to load. Its outcome shows nothing of what the tests check.
 */
export const ranNoTests = (run: { readonly outputTail: string; readonly tests: CheckTests | null | undefined }) => {
  const tests = run.tests ?? undefined

  if (tests !== undefined && tests.reports > 0) return tests.passed + tests.failed === 0
  const output = run.outputTail.replaceAll(ansiColours, '')

  return (
    noTestsRan.some(pattern => pattern.test(output)) &&
    !testsPassed.some(pattern => pattern.test(output)) &&
    (tests?.failedTests ?? []).every(isFileName)
  )
}

/** What the Runner records, with exit 127, of a check whose directory a checkout does not have. */
export const missingDirectoryOutput = (directory: string) => `No directory ${directory} in this checkout`

const missingDirectoryLine = /^No directory .+ in this checkout$/u

/** What shells, package runners and runtimes print, each on a line of its own, for a program that is not installed. */
const missingProgramLines = [
  // sh, bash and zsh
  /^(?:\S+: )?(?:(?:line )?\d+: )?\S+: command not found$/u,
  /^\S+: (?:line )?\d+: \S+: (?:not found|Permission denied)$/u,
  /^\S+: \S+: Permission denied$/u,
  /^(?:\S+: )?command not found: \S+$/iu,
  /^'[^']+' is not recognized as an internal or external command,?/u,
  // pnpm and yarn
  /^(?:ERR_PNPM_\w+\s+|error )?Command "[^"]+" not found\b/u,
  /^Usage Error: The project in .+ doesn't seem to have been installed\b/u,
  /^Internal Error: .+: This package doesn't seem to be present in your lockfile\b/u,
  // yarn and bun; a name with a colon is a script's, which no install brings
  /^Usage Error: Couldn't find a script named "[^":]+"\.$/u,
  /^error: Script not found "[^":]+"$/u,
  /^error: Module not found "(?:[^"]*[\\/])?node_modules[\\/][^"]*"$/u,
  // npm and bunx
  /^npm (?:error|ERR!) (?:npx )?canceled due to missing packages\b/u,
  /^(?:npm (?:error|ERR!)|error:) could not determine executable to run\b/u,
  // python -m, uv and cargo
  /^\S*python[\d.]*(?:\.exe)?: No module named [\w-]+$/u,
  /^error: Failed to spawn: \S+$/u,
  /^error: no such command: \S+$/u,
  /^Error: spawn \S+ ENOENT$/u
]

/** What node prints when the program it is given, such as `node_modules/vitest/vitest.mjs`, is not installed. */
const missingNodeProgram =
  /^Error: Cannot find module '[^'\n]*[\\/]node_modules[\\/][^'\n]*'$[\s\S]*^\s*requireStack: \[\]/mu

/** What make prints for a program it runs without a shell; without the failed target, the line may name a makefile. */
const missingMakeProgram =
  /^\S*make(?:\[\d+\])?: \S+: (?:No such file or directory|Command not found|Permission denied)\n\S*make(?:\[\d+\])?: \*\*\* \[.+\] Error \d+$/mu

/**
 * How mise ends a failure of its own, such as a tool it cannot install or a config it does not trust, but not a task's.
 * A task the repository does not define, or one that ran out of time, is not a missing program.
 */
const miseFailure =
  /(?<!^mise ERROR (?:no tasks? |task not found: |unknown command: |mise run timed out )[\s\S]*)^mise ERROR Version: /mu

const missingPrograms = [missingNodeProgram, missingMakeProgram, miseFailure]

/** The start of a package's name, which a path, an alias or jest's `<rootDir>` does not have. */
const packageStart = String.raw`(?![./\\<#~]|@/|[A-Za-z]:)`

/** An error's first words, with what vitest, mocha or a script's own prefix puts before them. */
const errorStart = String.raw`^[^\w\n]*(?:ERROR: |Caused by: )?(?:Type)?Error(?: \[ERR_MODULE_NOT_FOUND\])?: `

const configFile = String.raw`[\\/](?:vite|vitest|jest|playwright)\.(?:[\w-]+\.)*config\.(?:[\w-]+\.)*[cm]?[jt]s`

const runnerFile = String.raw`[\\/]node_modules[\\/](?:vitest|@vitest[\\/][\w-]+|mocha|jest-[\w-]+|@jest[\\/][\w-]+)[\\/].*`

/** A repository's own setup file, which its config may name without its extension, is called one; a package seldom is. */
const unlessSetup = String.raw`(?![^\s'./\\]*[sS]etup)`

const linesPattern = (...parts: readonly string[]) => new RegExp(parts.join(''), 'mu')

/** What node and the test runners print when a package they load before any test, by a flag or their config, is not installed. */
const missingPreloads = [
  // node --import names the directory it started in, and an import in a file names that file.
  linesPattern(
    errorStart,
    String.raw`Cannot find package '[^'\n]+' imported from .*(?:[\\/]|${configFile}|${runnerFile})$`
  ),
  linesPattern(
    errorStart,
    String.raw`Cannot find module '${packageStart}[^'\n]+'\nRequire stack:\n- internal\/preload$(?!\n- )`
  ),
  linesPattern(errorStart, String.raw`Cannot find module '${packageStart}[^'\n]+'\nRequire stack:\n- .*${runnerFile}$`),
  linesPattern(
    errorStart,
    String.raw`Cannot find module '${packageStart}[^'\n]+'\nRequire stack:\n(?:- .*\n)*?- .*${configFile}$`
  ),
  // bun
  linesPattern(String.raw`^error: preload not found: "${packageStart}[^"\n]+"$`),
  // vitest; it names a setup file's package as a path below its root, which only a file's extension or name tells from a file
  linesPattern(
    String.raw`^\W*Startup Error\W*\n`,
    String.raw`Error(?: \[ERR_MODULE_NOT_FOUND\])?: (?:Cannot find (?:package|module) '|Failed to load custom Reporter from )${packageStart}`
  ),
  /^\W*MISSING DEPENDENCY\s+Cannot find dependency '[^'\n]+'/mu,
  linesPattern(
    String.raw`^\W*(?:FAIL\s.+|Unhandled Error\W*)\n`,
    String.raw`Error: (?:Cannot find module '(?!\.)[^'\n]*[\\/]${unlessSetup}[^'\n./\\]+'(?!\nRequire stack:)|Failed to load url \S*[\\/]${unlessSetup}[^\s./\\]+ \(resolved id: [^\n)]+\)\. Does the file exist\?)$`
  ),
  // jest
  linesPattern(
    String.raw`^\W*Validation Error:\s+`,
    String.raw`(?:(?:Preset|Module) ${packageStart}\S+ (?:in the \w+ option was )?not found\b|(?:Test environment|Jest Runner|Jest Sequencer|Watch plugin) ${packageStart}\S+ cannot be found\b)`
  ),
  linesPattern(
    errorStart,
    String.raw`Could not resolve a module for a custom reporter\.\n\s*Module name: ${packageStart}`
  ),
  // mocha
  linesPattern(
    String.raw`^Error: Unable to read\/parse .+: Error: Cannot find module '${packageStart}[^'\n]+'\n`,
    String.raw`Require stack:\n- .*[\\/]\.mocharc\.c?js$`
  ),
  linesPattern(errorStart, String.raw`Could not load (?:reporter|ui) "${packageStart}`)
]

/** What a runner prints of a test file that failed to load, or of finding none, where no test ran. */
const ranNoTestReport = [
  // node --test
  /^(?:\W*(?:tests|fail) 1|\W*pass 0|\s*✖ \S+\.\w+ \([\d.]+ms\))$/gmu,
  // vitest
  /^\s*❯ \S+ \(0 tests?\)(?: [\d.]+m?s)?$/gmu,
  /^\s*Test Files\s.*$/gmu,
  /^\s*Tests\s+no tests$/gmu,
  /^No test files found.*$/gmu,
  // jest
  /^Test Suites: .*$/gmu,
  /^Ran all test suites.*$/gmu
]

const tapComment = /^# /gmu

/** What a test runner prints only once it started: that no test ran, a count of its tests, or a test's outcome. */
const runnerStarted = [
  ...noTestsRan,
  /\b\d+ (?:tests?|examples?|pass(?:ed|ing)?|fail(?:ed|ing|ures?)?)\b/iu,
  /\b(?:tests(?: run)?|passed|failed|failures): \d+\b/iu,
  // node --test
  /^\W*(?:tests|pass|fail) \d+$/mu,
  /^\s*[✔✖] .+ \([\d.]+ms\)$/mu
]

/** What mise prints of its own, whose count of tools that failed to install is not one of tests. */
const miseLine = /^mise (?:ERROR|WARN|[^\w\s])/u

const showsRunnerStarted = (text: string) => {
  const output = text
    .split('\n')
    .filter(line => !miseLine.test(line.replace(scriptPrefix, '')))
    .join('\n')

  return runnerStarted.some(pattern => pattern.test(output))
}

const lackedPreload = (text: string) => {
  const output = text.replaceAll(tapComment, '')

  return (
    missingPreloads.some(pattern => pattern.test(output)) &&
    !showsRunnerStarted(ranNoTestReport.reduce((rest, line) => rest.replaceAll(line, ''), output))
  )
}

/** The command a package runner echoes before it runs it, whose test title may hold any words. */
const echoedCommand = /^[$>] /u

/**
 * Whether a failed run never started its program, because the checkout lacks it: its shell exited 126 or 127, or it
 * printed so and nothing shows a test runner started. A directory the checkout lacks is not a missing program.
 */
export const lackedProgram = (run: {
  readonly exitCode?: number | null | undefined
  readonly outputTail: string
  readonly tests: CheckTests | null | undefined
}) => {
  const output = run.outputTail.replaceAll(ansiColours, '').replaceAll('\r\n', '\n')

  if (missingDirectoryLine.test(output.trim())) return false

  // A shell exits 126 for a command it cannot execute and 127 for one it cannot find.
  if (run.exitCode === 126 || run.exitCode === 127) return true

  const tests = run.tests ?? undefined

  const failedTests = tests?.failedTests ?? []

  if (run.exitCode === 0 || (tests?.passed ?? 0) > 0 || !failedTests.every(isFileName)) return false

  const printed = output
    .split('\n')
    .map(line => [line, line.replace(scriptPrefix, '')])
    .filter(forms => !forms.some(text => echoedCommand.test(text)))

  const lines = printed.flat().map(line => line.trim())
  const texts = [0, 1].map(form => printed.map(forms => forms[form]).join('\n'))

  if (texts.some(lackedPreload)) return true

  if ((tests?.reports ?? 0) > 0 || failedTests.length > 0 || texts.some(showsRunnerStarted)) return false

  return (
    texts.some(text => missingPrograms.some(pattern => pattern.test(text))) ||
    lines.some(line => missingProgramLines.some(pattern => pattern.test(line)))
  )
}

/** The head's tests verify never ran: skipped there, while the baseline ran them or did not have them. */
export type TestsNotRun = {
  /** Skipped on the head, and ran on the baseline. */
  readonly skippedSinceBaseline: readonly string[]
  /** New on the head, and skipped there, so they never ran. */
  readonly newNotRun: readonly string[]
}

/**
 * Compares a check's tests at the head with the baseline's. Without a baseline to compare, as when the head's tree is
 * the baseline's, every skip is the baseline's; without a report on either side, nothing is known. A skip is left out
 * when `ranAtHead`, the digests of the tests any check ran at the head, holds it: a check that runs one file or one
 * test name reports the rest as skipped, though another check ran them.
 */
export const testsNotRun = (
  head: CheckTests | undefined,
  baseline: CheckTests | undefined,
  ranAtHead: ReadonlySet<string> = new Set()
): TestsNotRun | undefined => {
  if (head === undefined || head.reports === 0 || baseline === undefined || baseline.reports === 0) return undefined
  const ranOnBaseline = new Set(baseline.ranDigests)
  const skippedOnBaseline = new Set(baseline.skippedTests)

  const fresh = head.skippedTests.filter(
    id => !skippedOnBaseline.has(id) && !ranAtHead.has(testDigest(reportedTestId(id)))
  )

  return {
    skippedSinceBaseline: fresh.filter(id => ranOnBaseline.has(testDigest(reportedTestId(id)))),
    newNotRun: fresh.filter(id => !ranOnBaseline.has(testDigest(reportedTestId(id))))
  }
}

/**
 * `testsNotRun` as the head's Runner found it at `baselineTree` by running only the files of its skipped tests; those a
 * rerun has run since are left out.
 */
export const testsNotRunSince = (
  head: CheckTests | undefined,
  baselineTree: string,
  ranAtHead: ReadonlySet<string> = new Set()
): TestsNotRun | undefined => {
  if (head?.skipsSince?.baselineTree !== baselineTree) return undefined
  const { skippedSinceBaseline, newNotRun } = head.skipsSince
  const skipped = new Set(head.skippedTests)
  const stillSkipped = (id: string) => skipped.has(id) && !ranAtHead.has(testDigest(reportedTestId(id)))

  return { skippedSinceBaseline: skippedSinceBaseline.filter(stillSkipped), newNotRun: newNotRun.filter(stillSkipped) }
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/**
 * Finds which of `files`, paths from the repository's root, may hold a test by the file its report's id names. That path
 * can be from a workspace's directory, so it can be more than one's; none when the id names no file of these.
 */
export const testFilesAmong = (files: readonly string[]) => {
  const byName = new Map<string, string[]>()

  for (const file of files) {
    const named = byName.get(fileName(file))

    if (named === undefined) byName.set(fileName(file), [file])
    else named.push(file)
  }

  return (id: string): readonly string[] => {
    const parts = id.split(' > ')

    for (let length = 1; length <= parts.length; length++) {
      const named = parts.slice(0, length).join(' > ').replace(/^\.\//u, '')

      const found = /\.\w+$/u.test(named)
        ? (byName.get(fileName(named)) ?? []).filter(file => isPathOf(file, named))
        : []

      if (found.length > 0) return found
    }

    return []
  }
}

type CommandWord = {
  readonly value: string
  readonly quoted: boolean
  readonly operator: boolean
  readonly start: number
  readonly end: number
}

const escapableInDoubleQuotes = new Set(['"', '\\', '$', '`', '\n'])

const operatorChars = new Set([';', '|', '&', '\n', '(', ')'])

const isOperatorAt = (command: string, at: number) => {
  const char = command[at] ?? ''

  if (!operatorChars.has(char)) return false

  return char !== '&' || (!/[<>]/u.test(command[at - 1] ?? '') && command[at + 1] !== '>')
}

/** Splits `command` into POSIX shell words with their exact source spans; undefined on unclosed quotes or comments. */
const commandWordsOf = (command: string): readonly CommandWord[] | undefined => {
  const found: CommandWord[] = []
  let value: string | undefined
  let start = 0
  let quoted = false
  let quote: "'" | '"' | undefined

  const ended = (end: number) => {
    if (value !== undefined) found.push({ value, quoted, operator: false, start, end })
    value = undefined
    quoted = false
  }

  for (let at = 0; at <= command.length; at++) {
    const char = command[at]

    if (quote !== undefined && char !== undefined) {
      const next = command[at + 1]

      if (char === quote) quote = undefined
      else if (quote === '"' && char === '\\' && next !== undefined && escapableInDoubleQuotes.has(next)) {
        if (next !== '\n') value += next
        at++
      } else value += char

      continue
    }

    if (char !== undefined && isOperatorAt(command, at)) {
      ended(at)
      const opStart = at
      let operator = char

      while (isOperatorAt(command, at + 1)) operator += command[++at]
      found.push({ value: operator, quoted: false, operator: true, start: opStart, end: at + 1 })

      continue
    }

    if (char === undefined || /\s/u.test(char)) {
      ended(at)

      continue
    }

    if (value === undefined && char === '#') return undefined

    const starting = value === undefined

    if (starting) start = at
    value ??= ''

    if (char === "'" || char === '"') {
      quote = char
      quoted ||= starting
    } else if (char === '\\' && command[at + 1] === '\n') at++
    else if (char === '\\' && command[at + 1] !== undefined) value += command[++at] ?? ''
    else value += char
  }

  return quote !== undefined ? undefined : found
}

type TestRunner = 'vitest' | 'jest' | 'bun' | 'mocha' | 'pytest' | 'go'

const runnerFilterFlags: Record<TestRunner, ReadonlySet<string>> = {
  vitest: new Set(['-t', '--testNamePattern', '--test-name-pattern']),
  jest: new Set(['-t', '--testNamePattern', '--test-name-pattern']),
  bun: new Set(['-t', '--test-name-pattern', '--testNamePattern']),
  mocha: new Set(['-g', '--grep']),
  pytest: new Set(['-k']),
  go: new Set(['-run', '--run'])
}

const directRunnerPatterns: readonly (readonly [TestRunner, RegExp])[] = [
  ['vitest', /^vitest(?:\.(?:sh|[cm]?[jt]s))?$/u],
  ['jest', /^jest(?:\.(?:sh|[cm]?[jt]s))?$/u],
  ['mocha', /^mocha(?:\.(?:sh|[cm]?[jt]s))?$/u],
  ['pytest', /^(?:pytest|py\.test)(?:\.sh)?$/u]
]

const scriptRunnerPattern = /(?<![A-Za-z0-9])(vitest|jest|mocha|pytest)(?![A-Za-z0-9])/gu

const testCommandValueFlags = new Set([
  '--filter',
  '-F',
  '--config',
  '-c',
  '--project',
  '--root',
  '--rootDir',
  '--rootdir',
  '--dir',
  '--cwd',
  '-C',
  '--workspace',
  '--reporter',
  '--outputFile',
  '--selectProjects',
  '--preload',
  '--require',
  '-r',
  '--import',
  '--loader',
  '--setupFiles',
  '--setup-files',
  '--globalSetup',
  '--env-file',
  '--tsconfig',
  '--tsconfig-override',
  '-p',
  '--confcutdir'
])

const goCommandValueFlags = new Set([
  '-count',
  '-timeout',
  '-tags',
  '-p',
  '-parallel',
  '-coverprofile',
  '-o',
  '-exec',
  '-cpu',
  '-skip',
  '-bench',
  '-benchtime'
])

const commandShells = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])

const isCommandFlag = (word: CommandWord) => !word.quoted && word.value.startsWith('-')

const flagNameOf = (word: string) => word.split('=', 1)[0] ?? word

const isSingleTestFile = (word: CommandWord) => {
  const path = word.value.split('::', 1)[0] ?? word.value
  const name = path.split('/').at(-1) ?? path

  return (
    !isCommandFlag(word) &&
    /\.[A-Za-z0-9]+$/u.test(path) &&
    !/\.config\.[A-Za-z0-9]+$/u.test(name) &&
    /(?:^|[/_.-])(?:test|tests|spec)(?:[/_.-]|$)/u.test(path)
  )
}

const commandProgramName = (word: CommandWord | undefined) => word?.value.split('/').at(-1)

const runnerFromName = (name: string | undefined): TestRunner | undefined =>
  name === undefined ? undefined : directRunnerPatterns.find(([, pattern]) => pattern.test(name))?.[0]

const runnerFromScript = (script: string | undefined): TestRunner | undefined => {
  if (script === undefined) return undefined
  const direct = runnerFromName(script)

  if (direct !== undefined) return direct

  const matches = new Set(
    [...script.matchAll(scriptRunnerPattern)].flatMap(match => {
      const runner = runnerFromName(match[1])

      return runner === undefined ? [] : [runner]
    })
  )

  return matches.size === 1 ? [...matches][0] : undefined
}

const skipFlags = (words: readonly CommandWord[], from: number, valueFlags: ReadonlySet<string>) => {
  let at = from

  while (at < words.length) {
    const word = words[at]

    if (word === undefined || !isCommandFlag(word)) return at

    if (word.value === '--') return at + 1
    at += !word.value.includes('=') && valueFlags.has(word.value) ? 2 : 1
  }

  return at
}

type CommandRunner = { readonly runner: TestRunner; readonly from: number; readonly viaScript: boolean }

const testRunnerOf = (words: readonly CommandWord[]): CommandRunner | undefined => {
  const program = words.findIndex(word => !/^[A-Za-z_]\w*=/u.test(word.value))

  if (program === -1) return undefined
  const name = commandProgramName(words[program])

  if (name === undefined) return undefined

  if (commandShells.has(name)) {
    let at = program + 1

    while (at < words.length) {
      const word = words[at]

      if (word === undefined || !isCommandFlag(word)) break

      if (/^-[^-]*c/u.test(word.value)) return undefined
      at++
    }

    const runner = runnerFromName(commandProgramName(words[at]))

    return runner === undefined ? undefined : { runner, from: at + 1, viaScript: false }
  }

  if (name === 'go') {
    const next = words[program + 1]

    return next !== undefined && !next.quoted && next.value === 'test'
      ? { runner: 'go', from: program + 2, viaScript: false }
      : undefined
  }

  const direct = runnerFromName(name)

  if (direct !== undefined) return { runner: direct, from: program + 1, viaScript: false }

  if (name === 'bun') {
    const at = skipFlags(words, program + 1, testCommandValueFlags)
    const sub = words[at]

    if (sub === undefined || sub.quoted) return undefined

    if (sub.value === 'test') return { runner: 'bun', from: at + 1, viaScript: false }

    if (sub.value === 'run' || sub.value === 'run-script') {
      const script = skipFlags(words, at + 1, testCommandValueFlags)
      const runner = runnerFromScript(words[script]?.value)

      return runner === undefined ? undefined : { runner, from: script + 1, viaScript: true }
    }

    if (sub.value === 'x') {
      const target = skipFlags(words, at + 1, testCommandValueFlags)
      const runner = runnerFromName(commandProgramName(words[target]))

      return runner === undefined ? undefined : { runner, from: target + 1, viaScript: false }
    }

    const runner = runnerFromName(commandProgramName(sub))

    return runner === undefined ? undefined : { runner, from: at + 1, viaScript: false }
  }

  if (name === 'bunx' || name === 'npx' || name === 'node') {
    const target = skipFlags(words, program + 1, testCommandValueFlags)
    const runner = runnerFromName(commandProgramName(words[target]))

    return runner === undefined ? undefined : { runner, from: target + 1, viaScript: false }
  }

  if (name === 'npm' || name === 'pnpm' || name === 'yarn') {
    const at = skipFlags(words, program + 1, testCommandValueFlags)
    const sub = words[at]

    if (sub === undefined || sub.quoted) return undefined

    if (sub.value === 'run' || sub.value === 'run-script') {
      const script = skipFlags(words, at + 1, testCommandValueFlags)
      const runner = runnerFromScript(words[script]?.value)

      return runner === undefined ? undefined : { runner, from: script + 1, viaScript: true }
    }

    if (sub.value === 'exec' || sub.value === 'dlx') {
      const target = skipFlags(words, at + 1, testCommandValueFlags)
      const runner = runnerFromName(commandProgramName(words[target]))

      return runner === undefined ? undefined : { runner, from: target + 1, viaScript: false }
    }

    const runner = runnerFromScript(sub.value)

    if (runner === undefined) return undefined

    return { runner, from: at + 1, viaScript: runnerFromName(sub.value) === undefined }
  }

  if (/^python3?(?:\.\d+)?$/u.test(name)) {
    const flag = words[program + 1]
    const mod = words[program + 2]

    return flag !== undefined && !flag.quoted && flag.value === '-m' && runnerFromName(mod?.value) === 'pytest'
      ? { runner: 'pytest', from: program + 3, viaScript: false }
      : undefined
  }

  if (name === 'uv' || name === 'poetry') {
    const sub = words[program + 1]

    if (sub === undefined || sub.quoted || sub.value !== 'run') return undefined
    const target = skipFlags(words, program + 2, testCommandValueFlags)
    const runner = runnerFromName(commandProgramName(words[target]))

    return runner === undefined ? undefined : { runner, from: target + 1, viaScript: false }
  }

  return undefined
}

const withoutSpan = (command: string, start: number, end: number) => {
  const before = command.slice(0, start).trimEnd()
  const after = command.slice(end).trimStart()

  return before === '' ? after : after === '' ? before : `${before} ${after}`
}

type FoundTitleFilter = { readonly words: readonly number[]; readonly start: number; readonly end: number }

const findTitleFilter = (
  words: readonly CommandWord[],
  from: number,
  flags: ReadonlySet<string>,
  valueFlags: ReadonlySet<string>,
  allowAfterDoubleDash = false
): FoundTitleFilter | null | undefined => {
  const found: FoundTitleFilter[] = []
  let seenDoubleDash = false

  for (let index = from; index < words.length; index++) {
    const word = words[index]

    if (word === undefined) continue

    if (!word.quoted && word.value === '--') {
      if (!allowAfterDoubleDash || seenDoubleDash) break
      seenDoubleDash = true

      continue
    }

    if (!word.quoted && !word.value.includes('=') && valueFlags.has(word.value)) {
      index++

      continue
    }

    const flag = flagNameOf(word.value)

    if (word.quoted || !flags.has(flag)) continue
    const inline = word.value.includes('=')
    const value = inline ? { ...word, value: word.value.slice(flag.length + 1) } : words[index + 1]

    if (value === undefined || value.operator || value.value.trim() === '' || (!inline && isCommandFlag(value))) {
      return null
    }

    found.push({ words: inline ? [index] : [index, index + 1], start: word.start, end: value.end })

    if (!inline) index++
  }

  return found.length > 1 ? null : found[0]
}

const commandOperands = (
  words: readonly CommandWord[],
  from: number,
  filter: FoundTitleFilter | undefined,
  flags: ReadonlySet<string>
) =>
  words.filter((word, index) => {
    const before = words[index - 1]

    return (
      index >= from &&
      !filter?.words.includes(index) &&
      !(!word.quoted && /^\d*[<>]/u.test(word.value)) &&
      !(before !== undefined && !before.quoted && /^\d*[<>]+&?$/u.test(before.value)) &&
      !(before !== undefined && !before.quoted && flags.has(before.value))
    )
  })

/**
 * `command` with its test-name filter removed, so the whole test file (or Go package) it names runs; undefined when
 * `command` runs no single filtered test file, has shell operators, comments, unclosed quotes, an unrecognized runner,
 * or already has no filter to remove.
 */
export const unfilteredTestCommand = (command: string): string | undefined => {
  const words = commandWordsOf(command)

  if (words === undefined || words.some(word => word.operator)) return undefined
  const detected = testRunnerOf(words)

  if (detected === undefined) return undefined
  const { runner, from, viaScript } = detected
  const flags = runnerFilterFlags[runner]

  if (runner === 'go') {
    const filter = findTitleFilter(words, from, flags, goCommandValueFlags)

    if (filter == null) return undefined
    const packages = commandOperands(words, from, filter, goCommandValueFlags).filter(word => !isCommandFlag(word))
    const [only] = packages

    return only === undefined || packages.length !== 1 || only.value.includes('...')
      ? undefined
      : withoutSpan(command, filter.start, filter.end)
  }

  const filter = findTitleFilter(words, from, flags, testCommandValueFlags, viaScript)

  if (filter === null) return undefined
  const files = commandOperands(words, from, filter, testCommandValueFlags).filter(isSingleTestFile)
  const [fileWord] = files

  if (fileWord === undefined || files.length !== 1) return undefined

  if (filter !== undefined) {
    const next = withoutSpan(command, filter.start, filter.end)

    return next === '' || next === command ? undefined : next
  }

  if (runner !== 'pytest' || fileWord.quoted || !fileWord.value.includes('::')) return undefined
  const at = command.indexOf('::', fileWord.start)
  const filePart = fileWord.value.slice(0, fileWord.value.indexOf('::'))

  if (at === -1 || at >= fileWord.end || command.slice(fileWord.start, at) !== filePart) return undefined

  const next = `${command.slice(0, at)}${command.slice(fileWord.end)}`

  return next === '' || next === command ? undefined : next
}
