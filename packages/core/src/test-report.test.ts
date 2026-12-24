import { describe, expect, test } from 'vitest'
import {
  checkTests,
  failedTestOfLine,
  failedTestsOf,
  isTestReportName,
  junitTestCases,
  ranNoTests,
  reportedTestId,
  storableTestId,
  storableTests,
  testDigest,
  testsNotRun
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
      ['not ok 3 - adds two numbers', 'adds two numbers']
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

  test('storableTests escapes skippedRerun skippedTests as well as skippedTests', () => {
    const tests = {
      ...checkTests([`<testcase classname="s.test.ts" name="a&#0;b"><skipped/></testcase>`]),
      skippedRerun: { skippedTests: ['s.test.ts > a\u0000b'], failedTests: ['s.test.ts > c'] }
    }

    expect(storableTests(tests)).toMatchObject({
      skippedTests: [storableTestId('s.test.ts > a\u0000b')],
      skippedRerun: { skippedTests: [storableTestId('s.test.ts > a\u0000b')], failedTests: ['s.test.ts > c'] }
    })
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
