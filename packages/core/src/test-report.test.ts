import { describe, expect, test } from 'vitest'
import {
  checkTests,
  failedTestOfLine,
  failedTestsOf,
  isTestReportName,
  junitTestCases,
  lackedProgram,
  missingDirectoryOutput,
  ranNoTests,
  reportedTestId,
  reportedTests,
  storableTestId,
  storableTests,
  testDigest,
  testFilesAmong,
  testsNotRun,
  testsNotRunSince,
  unfilteredTestCommand
} from './test-report'

/** As `bun test --reporter=junit` writes it: nested suites, a file attribute and entity-encoded names. */
const bunReport = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="4">
  <testsuite name="a.test.ts" file="a.test.ts">
    <testsuite name="outer &amp; &lt;x&gt;" file="a.test.ts" line="2">
      <testcase name="runs" classname="outer &amp; &lt;x&gt;" time="0.000024" file="a.test.ts" line="3" assertions="1" />
      <testcase name="skips &quot;q&quot;" classname="outer &amp; &lt;x&gt;" time="0" file="a.test.ts" line="3">
        <skipped />
      </testcase>
    </testsuite>
    <testcase name="top fails" classname="" time="0.000853" file="a.test.ts" line="6">
      <failure type="AssertionError" message="expect(received)">AssertionError</failure>
    </testcase>
  </testsuite>
</testsuites>`

/** As vitest's junit reporter writes it: the file as classname, suites in the name. */
const vitestReport = `<testsuites name="vitest tests">
  <testsuite name="src/docker.test.ts">
    <testcase classname="src/docker.test.ts" name="docker &gt; starts a container" time="0">
      <skipped/>
    </testcase>
    <testcase classname="src/docker.test.ts" name="docker &gt; stops it" time="0.1"></testcase>
    <testcase classname="src/docker.test.ts" name="docker &gt; errs" time="0.1"><error message="boom"/></testcase>
  </testsuite>
</testsuites>`

describe('test reports', () => {
  test('reads each test case of bun’s and vitest’s JUnit reports, with its status', () => {
    expect(junitTestCases(bunReport)).toEqual([
      { id: 'a.test.ts > outer & <x> > runs', status: 'passed' },
      { id: 'a.test.ts > outer & <x> > skips "q"', status: 'skipped' },
      { id: 'a.test.ts > top fails', status: 'failed' }
    ])
    expect(junitTestCases(vitestReport)).toEqual([
      { id: 'src/docker.test.ts > docker > starts a container', status: 'skipped' },
      { id: 'src/docker.test.ts > docker > stops it', status: 'passed' },
      { id: 'src/docker.test.ts > docker > errs', status: 'failed' }
    ])
  })

  test('counts a check’s tests across its reports, a test reported twice by its worst status', () => {
    const tests = checkTests([
      vitestReport,
      '<testcase classname="src/docker.test.ts" name="docker &gt; stops it"><skipped/></testcase>'
    ])

    expect(tests).toEqual({
      reports: 2,
      passed: 0,
      failed: 1,
      skipped: 2,
      skippedTests: ['src/docker.test.ts > docker > starts a container', 'src/docker.test.ts > docker > stops it'],
      ranDigests: [testDigest('src/docker.test.ts > docker > errs')],
      failedTests: ['src/docker.test.ts > docker > errs']
    })
  })

  test('keeps a numeric entity past the last code point as written, rather than failing the report', () => {
    expect(junitTestCases('<testcase classname="a" name="x &#x110000; &#65; y"/>')).toEqual([
      { id: 'a > x &#x110000; A y', status: 'passed' }
    ])
  })

  test('names only JUnit XML files as reports', () => {
    expect(
      ['junit.xml', 'vitest-junit.xml', 'api.junit.xml', 'coverage.xml', 'junit.txt'].filter(isTestReportName)
    ).toEqual(['junit.xml', 'vitest-junit.xml', 'api.junit.xml'])
  })
})

describe('tests that ran past their time limits', () => {
  const testcase = (name: string, body: string) =>
    `<testcase classname="src/a.test.ts" name="${name}" time="1">${body}</testcase>`

  const vitestTimeout = `<failure message="Test timed out in 30000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with &quot;testTimeout&quot;." type="TestTimeoutError">
TestTimeoutError: Test timed out in 30000ms.
</failure>`

  const vitestHookTimeout = `<failure message="Hook timed out in 120000ms.
If this is a long-running hook, pass a timeout value as the last argument." type="HookTimeoutError"></failure>`

  const bunTimeout = '<failure type="TimeoutError" message="test timed out" />'
  const assertion = '<failure message="expected 1 to be 2" type="AssertionError">Test timed out in 30000ms.</failure>'

  const timedOut = (reports: readonly string[], printed: readonly string[] = []) =>
    checkTests(reports, printed).timedOut

  test('says when that is all any failed test did, in vitest’s and bun’s reports', () => {
    expect(timedOut([testcase('waits', vitestTimeout) + testcase('sets up', vitestHookTimeout)])).toBe(true)
    expect(timedOut([testcase('waits', bunTimeout), testcase('adds', '')], ['src/a.test.ts > waits'])).toBe(true)
  })

  test('says nothing where a test failed another way, or none failed', () => {
    expect(timedOut([testcase('waits', vitestTimeout) + testcase('adds', assertion)])).toBeUndefined()
    expect(timedOut([testcase('waits', vitestTimeout + assertion)])).toBeUndefined()
    expect(timedOut([testcase('waits', vitestTimeout)], ['src/b.test.ts > adds'])).toBeUndefined()
    expect(timedOut([testcase('waits', '<failure/>')])).toBeUndefined()
    expect(timedOut([testcase('adds', '')])).toBeUndefined()
    expect(timedOut([], ['src/a.test.ts > waits'])).toBeUndefined()
    expect(checkTests([testcase('waits', vitestTimeout)], [], true).timedOut).toBeUndefined()
  })
})

describe('failed tests', () => {
  test('reads the failed test each runner’s output line names', () => {
    const named = [
      ['(fail) outer > inner > adds [0.12ms]', 'outer > inner > adds'],
      [' FAIL  src/docker.test.ts > docker > errs', 'src/docker.test.ts > docker > errs'],
      [' FAIL  |@kitman/api| src/a.test.ts > b', 'src/a.test.ts > b'],
      [' FAIL  src/my dir/b.test.ts > x', 'src/my dir/b.test.ts > x'],
      [' FAIL  my dir/b.test.ts > x [ y ]', 'my dir/b.test.ts > x [ y ]'],
      ['FAIL src/my dir/b.test.ts', 'src/my dir/b.test.ts'],
      // jest, which names the file after its project's name, and gives the time of a slow one.
      ['FAIL src/a.test.ts (5.2 s)', 'src/a.test.ts'],
      ['FAIL src/my dir/b.test.ts (12.34 s, 210 MB heap size)', 'src/my dir/b.test.ts'],
      ['FAIL a.test.ts (210 MB heap size)', 'a.test.ts'],
      ['FAIL my dir/b.test.js', 'my dir/b.test.js'],
      ['FAIL my tests.spec.tsx (5 s)', 'my tests.spec.tsx'],
      ['FAIL my dir/__tests__/b.js', 'my dir/__tests__/b.js'],
      ['FAIL web src/a.test.ts', 'web src/a.test.ts'],
      [' FAIL  src/a.test.ts > waits (5.2 s)', 'src/a.test.ts > waits (5.2 s)'],
      [
        '\u001b[0m\u001b[7m\u001b[1m\u001b[31m FAIL \u001b[39m\u001b[22m\u001b[27m\u001b[0m \u001b[0m\u001b[7m\u001b[37m web app \u001b[39m\u001b[27m\u001b[0m \u001b[2msrc/\u001b[22m\u001b[1ma.test.ts\u001b[22m (\u001b[0m\u001b[7m5.2 s\u001b[27m\u001b[0m)',
        'src/a.test.ts'
      ],
      ['FAIL tests/foo', 'tests/foo'],
      // A path holds no ' > ', which starts the test's own name.
      [' FAIL  tests/foo dir > a.b > x', undefined],
      [' FAIL  my dir > a [ b.c [ d', undefined],
      [' FAIL  tests/foo dir > a.b', undefined],
      [' FAIL  foo dir > a.test.ts', undefined],
      [' FAIL  |p| c.test.ts [ a [ b/c.test.ts ]', 'c.test.ts'],
      [' FAIL  x/a [ b/c.test.ts [ x/a [ b/c.test.ts ]', 'x/a [ b/c.test.ts'],
      [' FAIL  src/a.test.ts > reads a\u2028b', 'src/a.test.ts > reads a\u2028b'],
      [' FAIL  |p| ../shared/b.test.ts [ packages/shared/b.test.ts ]', '../shared/b.test.ts'],
      // vitest colours a project's label instead of putting bars around it.
      [
        'bun run test:vitest | \u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m \u001b[30m\u001b[46m @kitman/agent-runtime \u001b[49m\u001b[39m src/a.test.ts\u001b[2m > \u001b[22mb',
        'src/a.test.ts > b'
      ],
      [
        '\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m \u001b[30m\u001b[43m my project \u001b[49m\u001b[39m src/c.test.ts\u001b[2m [ packages/p/src/c.test.ts ]\u001b[22m',
        'src/c.test.ts'
      ],
      // It names the merged report's label after the project's, with no bars or colours of its own.
      [
        '\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m \u001b[30m\u001b[46m my project \u001b[49m\u001b[39m \u001b[46m\u001b[1m TS \u001b[22m\u001b[49m src/a.test-d.ts\u001b[2m > \u001b[22mb',
        'src/a.test-d.ts > b'
      ],
      [' FAIL  |my project|  linux x64  src/a.test.ts > b  c.ts', 'src/a.test.ts > b  c.ts'],
      [' FAIL   linux  src/a.test.ts > b', 'src/a.test.ts > b'],
      [' FAIL  src/a.test.ts > reads  b.ts', 'src/a.test.ts > reads  b.ts'],
      ['FAIL tests/foo > x', 'tests/foo > x'],
      [' FAIL  src/a.test.ts [ src/a.test.ts ]', 'src/a.test.ts'],
      [' FAIL  |p| src/my dir/c.test.ts [ packages/p/src/my dir/c.test.ts ]', 'src/my dir/c.test.ts'],
      ['\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m src/a.test.ts\u001b[2m > \u001b[22mb', 'src/a.test.ts > b'],
      ['bun run test:vitest |  FAIL  src/a.test.ts > b', 'src/a.test.ts > b'],
      [`${'bun run test:vitest'.padEnd(180)} |  FAIL  |@kitman/api| src/a.test.ts > b`, 'src/a.test.ts > b'],
      ['@kitman/api test:bun: (fail) signs in [3.00ms]', 'signs in'],
      ['bun run --filter @kitman/api test:bun | @kitman/api test:bun: (fail) signs in [3.00ms]', 'signs in'],
      ['  ● outer › adds', 'outer › adds'],
      ['FAIL src/a.test.ts', 'src/a.test.ts'],
      ['FAIL a.test.ts', 'a.test.ts'],
      ['FAILED tests/test_a.py::test_adds[1-2] - assert 3 == 4', 'tests/test_a.py::test_adds[1-2]'],
      ['FAILED a.py::TestA::test_adds[a - b] - assert x[1] - 2', 'a.py::TestA::test_adds[a - b]'],
      ['FAILED a.py::test_adds - assert [1] == [2]', 'a.py::test_adds'],
      ['FAILED a.py::test_adds[a - assert', 'a.py::test_adds[a'],
      [`FAILED a.py::test_adds - ${'x'.repeat(5_000)}`, 'a.py::test_adds'],
      ['(fail) reads a\u2028b [0.12ms]', 'reads a\u2028b'],
      ['    --- FAIL: TestAdd/negative (0.00s)', 'TestAdd/negative'],
      ['test math::adds ... FAILED', 'math::adds'],
      ['not ok 3 - adds two numbers', 'adds two numbers'],
      ['not ok 3 - adds two numbers # time=12.1ms', 'adds two numbers'],
      ['not ok 3 - adds two numbers # time=12.1ms {', 'adds two numbers']
    ] as const

    expect(named.map(([line]) => failedTestOfLine(line))).toEqual(named.map(([, test]) => test))
  })

  test('names no test for a line that reports none', () => {
    const lines = [
      'error: script "test:suites" exited with code 1',
      'bun run test:vitest | Exited with code 1',
      ' ✓ src/a.test.ts (3 tests) 12ms',
      'FAIL',
      'FAILED (failures=1)',
      'test math::adds ... ok',
      'ok 3 - adds two numbers',
      'not ok 4 - adds later # TODO not written',
      'Tests  1 failed | 4311 passed (4312)',
      'FAILED to connect',
      'FAIL  0.3s total',
      'FAIL 1/2 checks',
      'FAIL 1/2',
      'FAIL could not read src/a.ts',
      'FAIL could not open a.test.ts again',
      'FAIL total',
      'FAIL read/write of a file',
      'FAIL github.com/a/b 0.5s',
      'FAIL http://localhost:3000/foo',
      'FAIL https://kitman.test',
      '● Console'
    ]

    expect(lines.filter(line => failedTestOfLine(line) !== undefined)).toEqual([])
  })

  test('reads only the first 1,000 characters of a line', () => {
    expect(failedTestOfLine(`(fail) ${'x'.repeat(5_000)}`)).toHaveLength(1_000 - '(fail) '.length)
  })

  test('takes bounded time for a line that is made to backtrack', () => {
    const rests = [
      'a::',
      'a::b - ',
      ' - b',
      ' › ',
      ' > ',
      ' [ ',
      './',
      '.a',
      '.a ',
      'a/ ',
      'a.b',
      '|',
      ' ',
      'FAIL ',
      '[',
      ']',
      '[]',
      ' [1ms',
      '# ',
      ' | '
    ]

    const starts = ['(fail) ', 'FAIL ', 'FAIL |', '● ', 'FAILED ', 'FAILED a::', 'FAILED a::b[', 'test ', 'not ok 1 ']

    const lines = starts.flatMap(start =>
      rests.flatMap(rest => [`${start}${rest.repeat(40_000)}\u2028x`, `${start}${rest.repeat(200)}\u2028x`])
    )

    const spaced = Array.from({ length: 500 }, () => `FAIL |p|${' '.repeat(980)}x`)

    const before = performance.now()
    lines.concat(spaced).forEach(failedTestOfLine)

    expect(performance.now() - before).toBeLessThan(2_000)
  })

  test('joins what the reports and the output name, each test once', () => {
    expect(
      failedTestsOf(['src/a.test.ts > b > errs'], ['src/a.test.ts > b > errs', 'outer > adds', 'outer > adds', 'rrs'])
    ).toEqual(['src/a.test.ts > b > errs', 'outer > adds', 'rrs'])
    // A workspace's vitest prints its files from the workspace, and reports them from the root.
    expect(failedTestsOf(['packages/core/src/a.test.ts > errs'], ['src/a.test.ts > errs'])).toEqual([
      'packages/core/src/a.test.ts > errs'
    ])
    expect(failedTestsOf(['src/a.test.ts > errs'], ['packages/core/src/a.test.ts > errs'])).toEqual([
      'src/a.test.ts > errs'
    ])
  })

  test('names a file that fails to import once, by its path', () => {
    const printed = (line: string) => failedTestOfLine(line) ?? ''

    expect(
      failedTestsOf(['src/a.test.ts > src/a.test.ts'], [printed(' FAIL  src/a.test.ts [ src/a.test.ts ]')])
    ).toEqual(['src/a.test.ts'])
    expect(
      failedTestsOf(
        ['packages/p/src/my dir/c.test.ts > src/my dir/c.test.ts'],
        [printed(' FAIL  |p| src/my dir/c.test.ts [ packages/p/src/my dir/c.test.ts ]')]
      )
    ).toEqual(['packages/p/src/my dir/c.test.ts'])
    expect(
      failedTestsOf(
        ['packages/shared/b.test.ts > ../shared/b.test.ts'],
        [printed(' FAIL  |p| ../shared/b.test.ts [ packages/shared/b.test.ts ]')]
      )
    ).toEqual(['packages/shared/b.test.ts'])

    for (const file of ['shared/b.test.ts', 'b.test.ts'])
      expect(failedTestsOf([`${file} > ../../${file}`], [printed(` FAIL  |p| ../../${file} [ ${file} ]`)])).toEqual([
        file
      ])
  })

  test('names a retried or repeated test once, without the attempts vitest prints after it', () => {
    const printed = [
      'src/r.test.ts > r (initial run)',
      'src/r.test.ts > r (1st retry)',
      'src/r.test.ts > r (2 times in 2nd retry)',
      'src/r.test.ts > r (initial run, 1st repeat)',
      'src/r.test.ts > r (3rd repeat)',
      'src/r.test.ts > r (2 times in initial run, 11th retry of 4th repeat)'
    ]

    expect(failedTestsOf(['packages/p/src/r.test.ts > r'], printed)).toEqual(['packages/p/src/r.test.ts > r'])
    expect(failedTestsOf([], printed)).toEqual(['src/r.test.ts > r'])
    expect(failedTestsOf([], ['my dir/r.test.ts > r (1st retry)'])).toEqual(['my dir/r.test.ts > r'])
    expect(failedTestsOf(['packages/p/src/r.test.ts > r'], ['src/r.test.ts > r (2 times)'])).toEqual([
      'packages/p/src/r.test.ts > r'
    ])
    // Its one name printed is the retried test's, so the name with no file is another suite's.
    expect(failedTestsOf(['r.test.ts > r'], ['r.test.ts > r (initial run)', 'r'])).toEqual(['r.test.ts > r', 'r'])
  })

  test('keeps a test’s own name that ends as vitest prints attempts', () => {
    expect(
      failedTestsOf(
        ['src/a.test.ts > syncs (initial run)', 'src/a.test.ts > syncs'],
        ['a.test.ts > syncs (initial run)']
      )
    ).toEqual(['src/a.test.ts > syncs (initial run)', 'src/a.test.ts > syncs'])
    expect(failedTestsOf([], ['a.test.ts > tries (2 times)'])).toEqual(['a.test.ts > tries (2 times)'])
    expect(failedTestsOf(['a.test.ts > outer > syncs (initial run)'], ['outer > syncs (initial run)'])).toEqual([
      'a.test.ts > outer > syncs (initial run)'
    ])
    expect(failedTestsOf(['outer syncs (1st retry) > outer syncs (1st retry)'], ['outer › syncs (1st retry)'])).toEqual(
      ['outer syncs (1st retry)']
    )
  })

  test('names once a file reported both by itself and by its repeated path', () => {
    expect(failedTestsOf(['src/a.test.ts > src/a.test.ts', 'src/a.test.ts'], [])).toEqual(['src/a.test.ts'])
  })

  test('takes a path from beside the workspace for the one from the root', () => {
    expect(failedTestsOf(['packages/shared/a.test.ts > x'], ['../shared/a.test.ts > x'])).toEqual([
      'packages/shared/a.test.ts > x'
    ])
  })

  test('keeps the failing tests of files whose names end alike, or that share a test’s name', () => {
    expect(failedTestsOf(['my-a.test.ts > x'], ['a.test.ts > x'])).toEqual(['my-a.test.ts > x', 'a.test.ts > x'])
    expect(
      failedTestsOf(['src/a.test.ts > x', 'src/b.test.ts > x'], ['b.test.ts > x', 'c.test.ts > x', 'a.test.ts > x'])
    ).toEqual(['src/a.test.ts > x', 'src/b.test.ts > x', 'c.test.ts > x'])
  })

  test('joins names longer than it keeps', () => {
    const long = 'x'.repeat(290)
    const reported = `packages/core/src/a.test.ts > ${long}`
    const shown = [reported.slice(0, 300)]

    expect(failedTestsOf([reported], [`src/a.test.ts > ${long}`])).toEqual(shown)
    expect(failedTestsOf([reported], [long])).toEqual(shown)

    const file = `packages/p/src/${'d'.repeat(200)}/a.test.ts`

    expect(failedTestsOf([`${file} > ${file.slice('packages/p/'.length)}`], [])).toEqual([file])
  })

  test('takes a name pytest prints for the test it reported', () => {
    const printed = [
      'tests/test_a.py::test_adds[a::b/c]',
      'tests/test_a.py::TestA::test_adds',
      'tests/test_b.py::test_adds'
    ]

    expect(
      failedTestsOf(
        [
          'tests.test_a > test_adds[a::b/c]',
          'tests.test_a.TestA > test_adds',
          'tests/test_b.py > tests.test_b > test_adds'
        ],
        [...printed, 'tests/test_c.py::test_adds']
      )
    ).toEqual([
      'tests.test_a > test_adds[a::b/c]',
      'tests.test_a.TestA > test_adds',
      'tests/test_b.py > tests.test_b > test_adds',
      'tests/test_c.py::test_adds'
    ])
  })

  test('takes a name jest prints for the test jest-junit reported', () => {
    const named = [
      ['outer inner adds > outer inner adds', 'outer inner adds'],
      ['src/a.test.js > outer inner adds > outer inner adds', 'src/a.test.js > outer inner adds > outer inner adds'],
      ['outer inner > adds', 'outer inner > adds'],
      ['outer › inner › adds > outer › inner › adds', 'outer › inner › adds'],
      ['outer › inner > adds', 'outer › inner > adds']
    ] as const

    for (const [reported, kept] of named)
      expect(failedTestsOf([reported], ['outer › inner › adds', 'outer › adds'])).toEqual([kept, 'outer › adds'])

    // vitest prints the reported test with its file, so jest's is another suite's.
    expect(failedTestsOf(['a.test.ts > outer > adds'], ['a.test.ts > outer > adds', 'outer › adds'])).toEqual([
      'a.test.ts > outer > adds',
      'outer › adds'
    ])
    expect(failedTestsOf(['a.test.ts > outer > adds'], ['outer adds'])).toEqual([
      'a.test.ts > outer > adds',
      'outer adds'
    ])
  })

  test('counts each test a runner names twice once towards the limit', () => {
    const numbers = Array.from({ length: 50 }, (_, index) => index)

    expect(
      failedTestsOf(
        numbers.map(index => `tests.test_a > test_${index}`),
        numbers.map(index => `tests/test_a.py::test_${index}`)
      )
    ).toEqual(numbers.map(index => `tests.test_a > test_${index}`))
  })

  test('joins many deeply nested names in bounded time', () => {
    const nested = (name: string, depth: number) => [name, ...Array.from({ length: depth }, () => 'a')].join(' > ')

    const reported = Array.from({ length: 50 }, (_, index) => nested(`${index}.ts`, 60))
    const printed = Array.from({ length: 1_000 }, (_, index) => nested(`${index}`, 98))

    const many = Array.from({ length: 10_000 }, (_, index) => nested(`${index}.ts`, 60))

    const before = performance.now()
    failedTestsOf(reported, printed)

    expect(performance.now() - before).toBeLessThan(200)

    const beforeMany = performance.now()
    failedTestsOf(many, printed)

    expect(performance.now() - beforeMany).toBeLessThan(2_000)
  })

  test('takes a name bun prints with no file for the test it reported', () => {
    expect(failedTestsOf(['a.test.ts > signs in'], ['signs in', 'signs in'])).toEqual(['a.test.ts > signs in'])
    expect(failedTestsOf(['a.test.ts > deep > inner > outer > adds'], ['outer > inner > deep > adds'])).toEqual([
      'a.test.ts > deep > inner > outer > adds'
    ])
    expect(failedTestsOf(['a.test.ts > outer > inner > adds'], ['outer > inner > adds'])).toEqual([
      'a.test.ts > outer > inner > adds'
    ])
  })

  test('keeps another suite’s failing test whose name ends as a reported one does', () => {
    // vitest prints the reported test with its file, so the name with none is another suite's.
    expect(failedTestsOf(['a.test.ts > signs in'], ['a.test.ts > signs in', 'signs in'])).toEqual([
      'a.test.ts > signs in',
      'signs in'
    ])
    expect(failedTestsOf(['a.test.ts > outer > signs in'], ['signs in'])).toEqual([
      'a.test.ts > outer > signs in',
      'signs in'
    ])
    expect(failedTestsOf(['errs'], ['b.test.ts > errs'])).toEqual(['errs', 'b.test.ts > errs'])
  })

  test('redacts a credential before it cuts the name that holds it', () => {
    const name = `${'x'.repeat(285)} glpat-abcdefghij0123456789`

    const [kept = ''] = failedTestsOf([], [name])

    expect(kept).toHaveLength(300)
    expect(kept).toContain('[REDACTED')
    expect(kept).not.toContain('glpat')
  })

  test('keeps at most 50 names of at most 300 characters', () => {
    const named = failedTestsOf(
      [],
      Array.from({ length: 60 }, (_, index) => `${index} ${'x'.repeat(400)}`)
    )

    expect(named).toHaveLength(50)
    expect(named[0]).toHaveLength(300)
  })
})

describe('testsNotRun', () => {
  const baseline = checkTests([
    '<testcase classname="s.test.ts" name="decodes the path"/><testcase classname="s.test.ts" name="needs root"><skipped/></testcase>'
  ])

  const head = checkTests([
    [
      '<testcase classname="s.test.ts" name="decodes the path"><skipped/></testcase>',
      '<testcase classname="s.test.ts" name="needs root"><skipped/></testcase>',
      '<testcase classname="d.test.ts" name="starts a container"><skipped/></testcase>',
      '<testcase classname="d.test.ts" name="stops it"/>'
    ].join('')
  ])

  test('lists the head’s skips the baseline ran, and its new tests that never ran, but not skips the baseline shares', () => {
    expect(testsNotRun(head, baseline)).toEqual({
      skippedSinceBaseline: ['s.test.ts > decodes the path'],
      newNotRun: ['d.test.ts > starts a container']
    })
  })

  test('leaves out a skip that another check ran at the head', () => {
    const ranByAnother = new Set([
      testDigest('d.test.ts > starts a container'),
      testDigest('s.test.ts > decodes the path')
    ])

    expect(testsNotRun(head, baseline, ranByAnother)).toEqual({ skippedSinceBaseline: [], newNotRun: [] })
  })

  test('knows nothing without a report on both trees', () => {
    expect(testsNotRun(head, undefined)).toBeUndefined()
    expect(testsNotRun(head, checkTests([]))).toBeUndefined()
    expect(testsNotRun(checkTests([]), baseline)).toBeUndefined()
  })

  test('keeps a test whose id Postgres cannot store distinct, and told from one the baseline ran', () => {
    const report = (tests: readonly (readonly [string, 'ran' | 'skipped'])[]) =>
      checkTests([
        tests
          .map(
            ([name, is]) =>
              `<testcase classname="s.test.ts" name="${name}">${is === 'skipped' ? '<skipped/>' : ''}</testcase>`
          )
          .join('')
      ])

    for (const unstorable of ['\u0000', '\ud800', '\udc00']) {
      const odd = `a${unstorable}b`

      expect(testsNotRun(storableTests(report([[odd, 'skipped']])), storableTests(report([[odd, 'ran']])))).toEqual({
        skippedSinceBaseline: [storableTestId(`s.test.ts > ${odd}`)],
        newNotRun: []
      })

      expect(
        testsNotRun(
          storableTests(
            report([
              [odd, 'skipped'],
              ['ab', 'skipped']
            ])
          ),
          storableTests(report([[odd, 'skipped']]))
        )
      ).toEqual({ skippedSinceBaseline: [], newNotRun: ['s.test.ts > ab'] })
    }
  })

  test('takes what its Runner asked of that baseline alone, less what has run since', () => {
    const asked = {
      ...head,
      skipsSince: {
        baselineTree: 'base',
        skippedSinceBaseline: ['s.test.ts > decodes the path', 's.test.ts > ran on the rerun'],
        newNotRun: ['d.test.ts > starts a container']
      }
    }

    expect(testsNotRunSince(asked, 'base')).toEqual({
      skippedSinceBaseline: ['s.test.ts > decodes the path'],
      newNotRun: ['d.test.ts > starts a container']
    })
    expect(testsNotRunSince(asked, 'base', new Set([testDigest('d.test.ts > starts a container')]))).toMatchObject({
      newNotRun: []
    })
    expect(testsNotRunSince(asked, 'another')).toBeUndefined()
    expect(testsNotRunSince(head, 'base')).toBeUndefined()
  })

  test('stores a test id unambiguously, and reads it back as reported', () => {
    const ids = [
      's > a\u0000b',
      's > a\\u0000b',
      '\\u0000',
      '\\',
      '\\\\',
      's > a\ud800b',
      's > a\udc00b',
      's > a\\ud800b',
      's > \u{1f600}',
      's > ab'
    ]

    const stored = ids.map(storableTestId)

    expect(new Set(stored).size).toBe(ids.length)
    expect(stored.map(reportedTestId)).toEqual(ids)
    expect(stored.every(id => !/\0|\p{Cs}/u.test(id))).toBe(true)
    expect(storableTestId('s > ab')).toBe('s > ab')
    expect(storableTestId('s > \u{1f600}')).toBe('s > \u{1f600}')
  })

  test('storableTests escapes the skipped tests of skippedRerun and skipsSince as well as skippedTests', () => {
    const tests = {
      ...checkTests([`<testcase classname="s.test.ts" name="a&#0;b"><skipped/></testcase>`]),
      skippedRerun: { skippedTests: ['s.test.ts > a\u0000b'], failedTests: ['s.test.ts > c'] },
      skipsSince: { baselineTree: 'base', skippedSinceBaseline: ['s.test.ts > a\u0000b'], newNotRun: ['\ud800'] }
    }

    expect(reportedTests(storableTests(tests))).toEqual(tests)
    expect(storableTests(tests)).toMatchObject({
      skippedTests: [storableTestId('s.test.ts > a\u0000b')],
      skippedRerun: { skippedTests: [storableTestId('s.test.ts > a\u0000b')], failedTests: ['s.test.ts > c'] },
      skipsSince: {
        skippedSinceBaseline: [storableTestId('s.test.ts > a\u0000b')],
        newNotRun: [storableTestId('\ud800')]
      }
    })
  })
})

describe('testFilesAmong', () => {
  const filesOf = testFilesAmong([
    'a.test.ts',
    'packages/x/src/a.test.ts',
    'packages/y/src/a.test.ts',
    'src/b > c.test.ts'
  ])

  test('finds the file a report names from the root or from a workspace, in each workspace that has it', () => {
    expect(filesOf('packages/x/src/a.test.ts > suite > name')).toEqual(['packages/x/src/a.test.ts'])
    expect(filesOf('src/a.test.ts > name')).toEqual(['packages/x/src/a.test.ts', 'packages/y/src/a.test.ts'])
    expect(filesOf('./src/b > c.test.ts > name')).toEqual(['src/b > c.test.ts'])
  })

  test('finds none for a test whose report names no file, or one that is not there', () => {
    expect(filesOf('github.com/acme/store > TestSaves')).toEqual([])
    expect(filesOf('src/gone.test.ts > name')).toEqual([])
    expect(filesOf('test.ts > name')).toEqual([])
  })
})

describe('ranNoTests', () => {
  const none = checkTests([])

  test('tells a run that errored before any test, or matched none, from one whose tests failed', () => {
    const loadError = [
      ' FAIL  src/pm-mission.test.ts [ src/pm-mission.test.ts ]',
      'Error: Cannot use describe() outside of the test runner. Run "bun test" to run tests.',
      ' Test Files  1 failed (1)',
      '      Tests  no tests'
    ].join('\n')

    expect(ranNoTests({ outputTail: loadError, tests: { ...none, failedTests: ['src/pm-mission.test.ts'] } })).toBe(
      true
    )
    expect(ranNoTests({ outputTail: 'No test files found, exiting with code 1', tests: none })).toBe(true)
    expect(ranNoTests({ outputTail: ' 0 pass\n 0 fail\nRan 0 tests across 1 file. [12.00ms]', tests: none })).toBe(true)
    expect(ranNoTests({ outputTail: 'No tests found, exiting with code 1', tests: none })).toBe(true)
    expect(ranNoTests({ outputTail: '============ no tests ran in 0.01s ============', tests: none })).toBe(true)
    expect(ranNoTests({ outputTail: 'testing: warning: no tests to run', tests: none })).toBe(true)
    expect(
      ranNoTests({
        outputTail:
          'load.test.ts:\n\n# Unhandled error between tests\nerror: boom\n\n 0 pass\n 1 fail\n 1 error\nRan 1 test across 1 file.',
        tests: none
      })
    ).toBe(true)
    expect(
      ranNoTests({
        outputTail: 'The following filters did not match any test files in --cwd="/repo":\n src/missing.test.ts',
        tests: none
      })
    ).toBe(true)
    expect(
      ranNoTests({ outputTail: 'Test filter "./missing.test.ts" had no matches in --cwd="/repo"', tests: none })
    ).toBe(true)
    expect(ranNoTests({ outputTail: 'error: regex "nomatch" matched 0 tests. Searched 1 file', tests: none })).toBe(
      true
    )

    expect(
      ranNoTests({
        outputTail: '(fail) pm mission > reads and does not act\n 0 pass\n 1 fail\nRan 1 test across 1 file.',
        tests: { ...none, failedTests: ['pm mission > reads and does not act'] }
      })
    ).toBe(false)
    expect(ranNoTests({ outputTail: 'FAIL', tests: none })).toBe(false)
  })

  test('reads JUnit reports that hold no test that ran as none run, whatever the output says', () => {
    const skippedOnly = checkTests(['<testcase classname="a.test.ts" name="needs root"><skipped/></testcase>'])
    const ranOne = checkTests(['<testcase classname="a.test.ts" name="runs"><failure/></testcase>'])

    expect(ranNoTests({ outputTail: 'FAIL', tests: skippedOnly })).toBe(true)
    expect(ranNoTests({ outputTail: 'Ran 0 tests across 1 file.', tests: ranOne })).toBe(false)
  })

  test('reads a run that exited 0 having run no test as none run', () => {
    expect(ranNoTests({ outputTail: 'PASS\nok  \texample.com/pm\t0.002s [no tests to run]', tests: none })).toBe(true)
    expect(ranNoTests({ outputTail: 'running 0 tests\n\ntest result: ok. 0 passed; 0 failed', tests: none })).toBe(true)
    expect(ranNoTests({ outputTail: ' Test Files  no tests\n      Tests  no tests', tests: none })).toBe(true)
  })

  test('does not take a run where some test passed for none run', () => {
    expect(
      ranNoTests({
        outputTail: 'ok  \texample.com/a\t0.002s [no tests to run]\nok  \texample.com/b\t0.004s',
        tests: none
      })
    ).toBe(false)
    expect(
      ranNoTests({
        outputTail:
          'running 2 tests\ntest result: ok. 2 passed; 0 failed\n\nrunning 0 tests\ntest result: ok. 0 passed',
        tests: none
      })
    ).toBe(false)
    expect(
      ranNoTests({
        outputTail: '# Unhandled error between tests\nerror: boom\n 3 pass\n 1 fail\n 1 error',
        tests: none
      })
    ).toBe(false)
  })

  test('does not take a test failure for none run where a workspace of the same run had no tests', () => {
    expect(
      ranNoTests({
        outputTail: 'Ran 0 tests across 0 files.\n(fail) store > saves\nRan 3 tests across 1 file.',
        tests: { ...none, failedTests: ['store > saves'] }
      })
    ).toBe(false)
  })
})

describe('lackedProgram', () => {
  const none = checkTests([])
  const lacked = (outputTail: string, exitCode = 1) => lackedProgram({ exitCode, outputTail, tests: none })

  test.each([126, 127])('reads a shell’s exit %i as a missing program', exitCode => {
    expect(lacked('', exitCode)).toBe(true)
  })

  test('does not read a directory the checkout lacks as a missing program', () => {
    expect(lacked(missingDirectoryOutput('packages/moved'), 127)).toBe(false)
  })

  test.each([
    'bash: line 1: vitest: command not found',
    'zsh: command not found: vitest',
    'sh: 1: vitest: not found',
    '@acme/web test: /bin/bash: line 1: vitest: command not found',
    'bash: ./node_modules/.bin/vitest: Permission denied',
    ' ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "vitest" not found',
    'error Command "vitest" not found.',
    "'vitest' is not recognized as an internal or external command,\r\noperable program or batch file.",
    'npm error npx canceled due to missing packages and no YES option: ["vitest@5.1.2"]',
    'npm error could not determine executable to run',
    'error: Script not found "vitest"',
    'error: Module not found "node_modules/vitest/vitest.mjs"',
    '/usr/bin/python3: No module named pytest',
    "node:internal/modules/cjs/loader:1607\n  throw err;\n\nError: Cannot find module '/repo/node_modules/vitest/vitest.mjs'\n    at Module._load {\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []\n}",
    'error: Failed to spawn: `pytest`\n  cause: No such file or directory (os error 2)',
    'error: no such command: `nextest`',
    'pytest tests/test_a.py::test_a\nmake: pytest: No such file or directory\nmake: *** [Makefile:2: test] Error 127',
    'make[1]: ./bin/pytest: No such file or directory\nmake[1]: *** [Makefile:2: test] Error 127\nmake: *** [Makefile:5: all] Error 2',
    'make: pytest: Command not found\nmake: *** [Makefile:2: test] Error 127',
    'Error: spawn vitest ENOENT\n    at ChildProcess._handle.onexit',
    "\u001B[31m\u001B[1mUsage Error\u001B[22m\u001B[39m: The project in /repo/web/package.json doesn't seem to have been installed - running an install there might help\n\n$ yarn run <scriptName> ...",
    'Usage Error: Couldn\'t find a script named "vitest".\n\n$ yarn run <scriptName> ...',
    'Internal Error: web@workspace:.: This package doesn\'t seem to be present in your lockfile; run "yarn install" to update the lockfile',
    'bun test v1.5.0 (9749a871a)\nerror: preload not found: "happy-dom"',
    "failed to load config from /repo/web/vitest.config.mjs\n\n⎯⎯⎯⎯⎯⎯⎯ Startup Error ⎯⎯⎯⎯⎯⎯⎯⎯\nError [ERR_MODULE_NOT_FOUND]: Cannot find package '@vitejs/plugin-vue' imported from /repo/web/node_modules/.vite-temp/vitest.config.mjs"
  ])('reads a missing program from what was printed, whatever the exit: %s', outputTail => {
    expect(lacked(outputTail)).toBe(true)
  })

  const miseEnd =
    'mise ERROR Version: 2026.12.6 linux-x64 (2026-12-09)\nmise ERROR Run with --verbose or MISE_VERBOSE=1 for more information'

  test.each([
    'mise ERROR No version is set for shim: pnpm. Run `mise use -g pnpm@12.6.0` to set a default, or `mise x pnpm@12.6.0 -- pnpm` to run it once.',
    'mise ERROR "vitest" couldn\'t exec process: No such file or directory',
    'mise by @jdx – installing 1 tool\nmise ✗ node@20.11.0  28ms · failed: Read-only file system\nmise ████████████████ 1/1 · installed 0 tools · 1 failed in 29ms\nmise ERROR Failed to install core:node@20.11.0: Read-only file system (os error 30)',
    'mise ERROR Tool not installed for shim: pnpm\nMissing tool version: aqua:pnpm/pnpm@9.0.0\nInstall all missing tools with: mise install',
    'mise ERROR error parsing config file: /repo/web/mise.toml\nmise ERROR Config files in /repo/web/mise.toml are not trusted.\nTrust them with `mise trust`. See https://mise.jdx.dev/cli/trust.html for more information.'
  ])('reads a failure of mise’s own as a missing program: %s', failure => {
    const outputTail = `${failure}\n${miseEnd}`

    expect(lackedNaming(outputTail)).toBe(true)
    expect(lackedNaming(outputTail.replaceAll(/^/gmu, '@acme/web test: '))).toBe(true)
    expect(lackedNaming(`${outputTail}\n      Tests  1 failed (1)`)).toBe(false)
  })

  test.each([
    ['a task that failed', '[test] $ ./check.sh\nwrong total\n[test] ERROR task failed'],
    [
      'a task that is not defined',
      `mise ERROR no task test:unitt found\n\nDid you mean one of these?\n  - test:unit\n${miseEnd}`
    ],
    ['a task that depends on one not defined', `mise ERROR task not found: build\n${miseEnd}`],
    [
      'a project without tasks',
      `mise ERROR no tasks defined in /repo/web. Are you in a project directory?\n${miseEnd}`
    ],
    ['a command mise lacks', `mise ERROR unknown command: test\n\nDid you mean:\n  mise test-tool\n${miseEnd}`],
    ['a task out of time', `[test] $ ./check.sh\nmise ERROR mise run timed out after 10s\n${miseEnd}`]
  ])('does not read as a missing program, run by mise: %s', (_, outputTail) => {
    expect(lackedNaming(outputTail)).toBe(false)
  })

  const missingImport = (imported: string, from: string) =>
    `node:internal/modules/package_json_reader:378\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find package '${imported}' imported from ${from}\n    at packageResolve (node:internal/modules/esm/resolve:751:25) {\n  code: 'ERR_MODULE_NOT_FOUND'\n}\n\nNode.js v26.15.1`

  const missingRequire = (required: string, stack: readonly string[]) =>
    `Error: Cannot find module '${required}'\nRequire stack:\n${stack.map(path => `- ${path}`).join('\n')}\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1603:15) {\n  code: 'MODULE_NOT_FOUND'\n}`

  const specSummary = (name: string) =>
    `✖ ${name} (28.430504ms)\nℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 1\n\n✖ failing tests:\n\ntest at ${name}:1:1\n✖ ${name} (28.430504ms)\n  'test failed'`

  const asTap = (output: string, name: string) =>
    `TAP version 13\n${output.replaceAll(/^/gmu, '# ')}\n# Subtest: ${name}\nnot ok 1 - ${name}\n  ---\n  error: 'test failed'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 1`

  const lackedNaming = (outputTail: string) =>
    lackedProgram({
      exitCode: 1,
      outputTail,
      tests: checkTests(
        [],
        outputTail.split('\n').flatMap(line => failedTestOfLine(line) ?? [])
      )
    })

  test.each([
    ['node --import', missingImport('tsx', '/repo/web/')],
    ['node --import of a scoped package', missingImport('@swc-node/register', 'C:\\repo\\web\\')],
    ['node --import --test', `${missingImport('tsx', '/repo/web/')}\n${specSummary('src/a.test.mjs')}`],
    [
      'a workspace script',
      `${missingImport('tsx', '/repo/web/')}\n${specSummary('a.test.mjs')}`.replaceAll(/^/gmu, '@acme/web test: ')
    ],
    ['node --import --test as TAP', asTap(missingImport('tsx', '/repo/web/'), '/repo/web/a.test.mjs')],
    ['node --require', missingRequire('ts-node/register', ['internal/preload'])]
  ])('reads a package preloaded before the tests and not installed as a missing program: %s', (_, outputTail) => {
    expect(lackedNaming(outputTail)).toBe(true)
  })

  test.each([
    ['a test file’s import', `${missingImport('left-pad', '/repo/a.test.mjs')}\n${specSummary('a.test.mjs')}`],
    ['a file of the repository, by --require', missingRequire('./setup.js', ['internal/preload'])],
    ['a file of the repository, by its path', missingRequire('/repo/setup.js', ['internal/preload'])],
    ['a require below the preload', missingRequire('left-pad', ['/repo/setup.js', 'internal/preload'])],
    ['a preload that requires another', missingRequire('left-pad', ['internal/preload', '/repo/setup.js'])],
    ['a file of the repository, preloaded by bun', 'error: preload not found: "./setup.ts"'],
    ['a script yarn lacks', 'Usage Error: Couldn\'t find a script named "test:unit".'],
    ['a named test', `${missingImport('tsx', '/repo/web/')}\n${specSummary('starts the worker')}`],
    ['a named test as TAP', asTap(missingImport('tsx', '/repo/web/'), 'starts the worker')],
    ['a passing test', `${missingImport('tsx', '/repo/web/')}\n✔ adds (0.5ms)\n${specSummary('a.test.mjs')}`],
    ['a vitest test', `${missingImport('tsx', '/repo/web/')}\n Tests  1 failed (1)`]
  ])('does not read a missing preload from %s', (_, outputTail) => {
    expect(lackedNaming(outputTail)).toBe(false)
  })

  const requiredByConfig = (required: string, config: string) =>
    `\n${missingRequire(required, [config, '/repo/node_modules/vite/dist/node/chunks/config.js'])}\n`

  const startupError = (error: string) =>
    `failed to load config from /repo/web/vitest.config.ts\n\n⎯⎯⎯⎯⎯⎯⎯ Startup Error ⎯⎯⎯⎯⎯⎯⎯⎯\n${error}`

  const vitestRanNone = (error: string, files = 'no tests') =>
    ` RUN  v5.1.2 /repo/web\n\n${error}\n\n Test Files  ${files}\n      Tests  no tests\n     Errors  1 error\n   Duration  189ms (tests 0ms)`

  const vitestFailedFile = (error: string) =>
    vitestRanNone(`⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯\n\n FAIL  a.test.ts [ a.test.ts ]\n${error}`, '1 failed (1)')

  const vitestUnhandled = (error: string) => `⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯\n${error}`

  const jestInvalid = (problem: string) =>
    `● Validation Error:\n\n  ${problem}\n\n  Configuration Documentation:\n  https://jestjs.io/docs/configuration\n`

  const jestRanNone = (problem: string) =>
    `FAIL ./a.test.js\n  ● Test suite failed to run\n\n${problem}\n\nTest Suites: 1 failed, 1 total\nTests:       0 total\nSnapshots:   0 total\nTime:        0.109 s\nRan all test suites matching /a.test.js/i with tests matching "adds 1 test".`

  const jsdomEnvironment =
    'Test environment jest-environment-jsdom cannot be found. Make sure the testEnvironment configuration option points to an existing node module.'

  const mochaFailed = (error: string) => `\n✖ ERROR: ${error}\n`

  test.each([
    [
      'vitest: its own config module',
      startupError(missingRequire('vitest/config', ['/repo/web/vitest.config.ts', '/cache/vite/dist/node.js']))
    ],
    [
      'vitest: a plugin of a config under another name',
      startupError(missingRequire('@vitejs/plugin-vue', ['/repo/web/unit.ts', '/repo/node_modules/vite/dist/node.js']))
    ],
    [
      'vitest: a reporter',
      startupError(
        "Error: Failed to load custom Reporter from vitest-sonar-reporter\n  [cause]: Error: Cannot find package 'vitest-sonar-reporter'"
      )
    ],
    ['vitest: coverage', " MISSING DEPENDENCY  Cannot find dependency '@vitest/coverage-v8'\n"],
    ['vitest: the environment', ` MISSING DEPENDENCY  Cannot find dependency 'jsdom'\n\n${vitestRanNone('')}`],
    [
      'vitest 3: the environment a test file names',
      vitestRanNone(
        vitestUnhandled(
          "Error: Cannot find package 'jsdom' imported from /repo/node_modules/vitest/dist/chunks/index.js"
        ),
        ' (1)'
      )
    ],
    [
      'vitest 5: the environment a test file names',
      vitestRanNone(
        vitestUnhandled(
          "Error: [vitest-pool]: Failed to start forks worker for test files /repo/web/a.test.ts.\n\nCaused by: Error: Cannot find package 'jsdom' imported from /repo/node_modules/vitest/dist/chunks/index.js"
        )
      )
    ],
    [
      'vitest: a setup file',
      vitestFailedFile("Error: Cannot find module '/repo/web/@testing-library/jest-dom/vitest'")
    ],
    [
      'vitest 2: a setup file',
      vitestFailedFile(
        'Error: Failed to load url /repo/web/fake-indexeddb/auto (resolved id: /repo/web/fake-indexeddb/auto). Does the file exist?'
      )
    ],
    [
      'vitest 5: a setup file',
      ` ❯ a.test.ts (0 test)\n\n${vitestFailedFile("Error: Cannot find module '/repo/web/jest-canvas-mock'")}`
    ],
    [
      'vitest: a global setup',
      `No test files found, exiting with code 1\n\nfilter: a.test.ts\n\n${vitestUnhandled("Error: Cannot find module '/@fs//repo/web/left-pad'")}`
    ],
    ['jest: a preset', jestInvalid('Preset ts-jest not found.')],
    ['jest: a preset, from a root', jestInvalid('Preset ts-jest not found relative to rootDir /repo/web.')],
    [
      'jest: a transform',
      jestInvalid('Module @swc/jest in the transform option was not found.\n         <rootDir> is: /repo')
    ],
    ['jest: a setup file', jestInvalid('Module fake-indexeddb/auto in the setupFiles option was not found.')],
    ['jest: the environment', jestInvalid(jsdomEnvironment)],
    ['jest: the environment a test file names', jestRanNone(`    ● Validation Error:\n\n      ${jsdomEnvironment}`)],
    [
      'jest: a runner',
      jestInvalid('Jest Runner jest-runner-eslint cannot be found. Make sure the runner configuration option')
    ],
    [
      'jest: a sequencer',
      jestInvalid('Jest Sequencer jest-sequencer cannot be found. Make sure the testSequencer configuration option')
    ],
    ['jest: a watch plugin', jestInvalid('Watch plugin jest-watch-typeahead/filename cannot be found. Make sure')],
    [
      'jest: a reporter',
      'Error: Could not resolve a module for a custom reporter.\n  Module name: jest-junit\n    at normalizeReporters'
    ],
    ['jest: a module of its config', requiredByConfig('ts-jest/presets', '/repo/web/jest.config.js')],
    [
      'jest: what loads its TypeScript config',
      "Error: Jest: Failed to parse the TypeScript config file /repo/jest.config.ts\nError: Cannot find package 'ts-node' imported from /repo/node_modules/jest-config/build/readConfigFileAndSetRootDir.js"
    ],
    ['playwright: a module of its config', requiredByConfig('@playwright/test', '/repo/web/playwright.config.ts')],
    [
      'an ES module config',
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'dotenv' imported from /repo/web/playwright.config.mjs"
    ],
    [
      'mocha 10: --require',
      mochaFailed(missingRequire('ts-node/register', ['/repo/node_modules/mocha/lib/nodejs/esm-utils.js']))
    ],
    [
      'mocha 12: --require',
      mochaFailed(
        "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'ts-node' imported from /repo/node_modules/mocha/lib/nodejs/esm-utils.cjs"
      )
    ],
    [
      'mocha: a module of its config',
      `Error: Unable to read/parse /repo/web/.mocharc.js: ${missingRequire('dotenv', ['/repo/web/.mocharc.js', '/repo/node_modules/mocha/lib/cli/config.js'])}`
    ],
    ['mocha: a reporter', mochaFailed('TypeError: Could not load reporter "mocha-junit-reporter":')],
    ['mocha: an interface', mochaFailed('Error: Could not load ui "mocha-each":')]
  ])('reads a package the runner loads before any test and not installed as a missing program: %s', (_, outputTail) => {
    expect(lackedNaming(outputTail)).toBe(true)
    expect(lackedNaming(outputTail.replaceAll(/^/gmu, '@acme/web test: '))).toBe(true)
    expect(lackedNaming(`${outputTail}\n      Tests  1 failed (1)`)).toBe(false)
    expect(lackedNaming(`${outputTail}\n  1 passing (2ms)`)).toBe(false)
  })

  test('reads it from a run whose report names only the file that failed to load', () => {
    const outputTail = vitestFailedFile("Error: Cannot find module '/repo/web/fake-indexeddb/auto'")

    const reporting = (cases: string) => lackedProgram({ exitCode: 1, outputTail, tests: checkTests([cases]) })

    expect(reporting('<testcase classname="a.test.ts" name="a.test.ts"><failure/></testcase>')).toBe(true)
    expect(reporting('<testcase classname="a.test.ts" name="adds"><failure/></testcase>')).toBe(false)
    expect(reporting('<testcase classname="a.test.ts" name="adds"/>')).toBe(false)
  })

  test.each([
    ['vitest: a module of its config', startupError(missingRequire('./plugins', ['/repo/web/vitest.config.ts']))],
    ['vitest: a reporter', startupError('Error: Failed to load custom Reporter from ./reporter.ts')],
    ['vitest: a setup file', vitestFailedFile("Error: Cannot find module '/repo/web/setup.ts'")],
    [
      'vitest 5: a setup file named without its extension',
      ` ❯ a.test.ts (0 test)\n\n${vitestFailedFile("Error: Cannot find module '/repo/web/test/setup'")}`
    ],
    [
      'vitest: a test’s own import',
      vitestFailedFile("Error: Cannot find package 'left-pad' imported from /repo/a.test.ts")
    ],
    [
      'vitest: a module by an alias',
      vitestFailedFile("Error: Cannot find module '/repo/src/cache' imported from /repo/a.test.ts")
    ],
    ['jest: a preset', jestInvalid('Preset ./preset not found.')],
    ['jest: a setup file', jestInvalid('Module <rootDir>/setup.js in the setupFiles option was not found.')],
    ['jest: the environment', jestInvalid('Test environment ./environment.js cannot be found. Make sure')],
    ['jest: a test’s own import', jestRanNone("    Cannot find module 'left-pad' from 'a.test.js'")],
    ['jest: a module of its config', requiredByConfig('./base', '/repo/web/jest.config.js')],
    [
      'mocha: a module of its config',
      `Error: Unable to read/parse /repo/web/.mocharc.js: ${missingRequire('./base', ['/repo/web/.mocharc.js', '/repo/node_modules/mocha/lib/cli/config.js'])}`
    ],
    ['vitest: a test’s own require of a file', vitestFailedFile(missingRequire('./nope', ['/repo/web/a.test.ts']))],
    [
      'vitest: a test’s own require of a package’s file',
      vitestFailedFile(missingRequire('left-pad/lib', ['/repo/web/a.test.ts']))
    ],
    ['mocha: a test’s own import', `\n Exception during run: ${missingRequire('left-pad', ['/repo/b.test.js'])}`],
    ['mocha: a reporter', mochaFailed('TypeError: Could not load reporter "./reporter":')]
  ])('does not read a file of the repository, or a test’s own import, as a missing program: %s', (_, outputTail) => {
    expect(lackedNaming(outputTail)).toBe(false)
  })

  test.each([
    'error: regex "says command not found" matched 0 tests. Searched 1 file',
    'sh: 1: husky: not found\nNo test files found, exiting with code 1',
    "make: unit.mk: No such file or directory\nmake: *** No rule to make target 'unit.mk'.  Stop.",
    'make: docker: No such file or directory\nmake: [Makefile:2: test] Error 127 (ignored)\nmake: *** [Makefile:3: test] Error 1',
    'Error: spawn docker ENOENT\n Test Files  1 failed (1)\n      Tests  no tests',
    "$ vitest run -t 'x'\nsh: 1: docker: not found\n Tests  1 failed (1)",
    '> bash: line 1: vitest: command not found',
    '✖ starts docker (7.006821ms)\n  Error: spawn docker ENOENT\nℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 1',
    '✖ failing tests:\n\n✖ starts docker (7.006821ms)\n  Error: spawn docker ENOENT',
    'sh: line 1: tool: command not found\n✖ runs the tool (4.1ms)\nℹ tests 1\nℹ fail 1',
    'sh: 1: husky: not found\nℹ tests 1\nℹ pass 0\nℹ fail 1',
    '@acme/web test: sh: 1: husky: not found\n@acme/web test: ℹ tests 1\n@acme/web test: ℹ fail 1',
    'sh: 1: docker: not found\nTests run: 1, Failures: 1, Errors: 0',
    'error: Module not found "src/moved.test.ts"',
    'ERROR: file or directory not found: tests/test_cache.py',
    "Error: Cannot find module '/repo/src/moved.test.mjs'\n  requireStack: []",
    "Error: Cannot find module 'left-pad'\nRequire stack:\n- /repo/node_modules/a/index.js",
    'error: Script not found "test:unit"',
    'AssertionError: expected 1 to be 2'
  ])('does not read one from a runner that started, or a test that moved: %s', outputTail => {
    expect(lacked(outputTail)).toBe(false)
  })

  test('does not read one from a run that passed, or that names or reports a test', () => {
    const outputTail = 'sh: 1: docker: not found'

    expect(lacked(outputTail, 0)).toBe(false)
    expect(lackedProgram({ exitCode: 1, outputTail, tests: { ...none, failedTests: ['a > b'] } })).toBe(false)
    expect(
      lackedProgram({
        exitCode: 1,
        outputTail,
        tests: checkTests(['<testcase classname="a" name="b"><failure/></testcase>'])
      })
    ).toBe(false)
  })
})

describe('unfilteredTestCommand', () => {
  test.each([
    ["sh vitest.sh pkg/totals.test.ts -t 'counts a refund'", 'sh vitest.sh pkg/totals.test.ts'],
    ["bun run test:vitest packages/app/a.test.ts -t 'handles drain'", 'bun run test:vitest packages/app/a.test.ts'],
    [
      "bun test src/a.test.ts --test-name-pattern='handles drain' --reporter=junit",
      'bun test src/a.test.ts --reporter=junit'
    ],
    ['vitest run --testNamePattern "counts & adds" pkg/totals.test.ts', 'vitest run pkg/totals.test.ts'],
    ["bun test --filter @kitman/core src/a.test.ts -t 'bar'", 'bun test --filter @kitman/core src/a.test.ts'],
    ["mocha test/a.test.js -g 'foo' > out.log 2>&1", 'mocha test/a.test.js > out.log 2>&1'],
    ["pytest tests/test_a.py -k 'test_foo'", 'pytest tests/test_a.py'],
    ['pytest tests/test_a.py::TestSuite::test_foo -v', 'pytest tests/test_a.py -v'],
    ["go test ./pkg -run '^TestRefund$'", 'go test ./pkg'],
    ["FOO=1 sh vitest.sh pkg/totals.test.ts -t 'counts a refund'", 'FOO=1 sh vitest.sh pkg/totals.test.ts'],
    ["bun run test:vitest pkg/totals.test.ts -- -t 'foo'", 'bun run test:vitest pkg/totals.test.ts --'],
    ["python3 -m pytest tests/test_a.py -k 'test_foo'", 'python3 -m pytest tests/test_a.py']
  ])('removes the test-name filter from %s', (command, expected) => {
    expect(unfilteredTestCommand(command)).toBe(expected)
  })

  test.each([
    'sh vitest.sh pkg/totals.test.ts',
    'bun run test',
    'sh vitest.sh --affected',
    "vitest run pkg/totals.test.ts -t ''",
    'vitest run pkg/totals.test.ts -t --bail',
    "vitest run pkg/totals.test.ts -t 'a' -t 'b'",
    "bun run db:migrate && vitest run pkg/totals.test.ts -t 'a'",
    "vitest run pkg/totals.test.ts -t 'foo'\necho done",
    "(vitest run pkg/totals.test.ts -t 'foo')",
    'vitest run pkg/totals.test.ts # -t foo',
    "vitest run pkg/totals.test.ts -t 'foo",
    'vitest run pkg/totals.test.ts -t "foo',
    'mocha test/a.test.js -t 5000',
    'rspec spec/a_spec.rb -t slow',
    'node tool.mjs -t 5000 fixtures/test.json',
    'vitest run pkg/totals.test.ts -g foo',
    'vitest run pkg/totals.test.ts -k foo',
    'bun run --filter -t test:vitest pkg/totals.test.ts',
    'vitest run pkg/totals.test.ts -- -t foo',
    'node tool.mjs fixtures/test_a.py::test_foo',
    "git grep 'foo'",
    "go test ./... -run '^TestFoo$'",
    "vitest run pkg/a.test.ts pkg/b.test.ts -t 'a'"
  ])('returns undefined for %s', command => {
    expect(unfilteredTestCommand(command)).toBeUndefined()
  })
})
