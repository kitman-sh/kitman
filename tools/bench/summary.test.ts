import { expect, test } from 'bun:test'
import { parseTestSummary, testRunProblems } from './summary'

const fixture = (name: string) => Bun.file(new URL(`fixtures/${name}`, import.meta.url)).text()

const testScript: string = (await Bun.file(new URL('../../package.json', import.meta.url)).json()).scripts[
  'test:suites'
]

const [vitest = '', , packages = '', apiBun = '', ciJob = ''] = [...testScript.matchAll(/'([^']+)'/g)].map(
  ([, command]) => command
)

const npmRelease = `${packages} | @kitman/npm-release test:`

/** The recorded log, relabelled with the commands the script runs today. */
const flakeLog = async () =>
  `${(await fixture('quality-test-vitest-flake.txt'))
    .replaceAll(/^vitest run +\|/gm, `${vitest} |`)
    .replaceAll(/^bun run --filter @kitman-sh\/loops --filter @kitman\/npm-release test +\|/gm, `${packages} |`)}
${apiBun} | @kitman/api test:bun: Exited with code 0
${apiBun} | Done in 1.00s
${ciJob} | Done in 1.00s
`

test('reads vitest and bun test counts from a passing platform:quality log', async () => {
  expect(parseTestSummary(await fixture('quality-08d-passing.txt'))).toEqual({
    vitest_files_passed: 555,
    vitest_files_failed: 0,
    vitest_files_skipped: 1,
    vitest_tests_passed: 4243,
    vitest_tests_failed: 0,
    vitest_tests_skipped: 5,
    vitest_duration_ms: 63020,
    bun_tests_passed: 85,
    bun_tests_failed: 0,
    bun_tests_skipped: 0,
    loops_test_ms: 4600,
    npm_release_test_ms: 57130
  })
})

test('counts the bun tests of the ci-job suite, whose lines carry no package label', () => {
  const log = `${ciJob} |  9 pass\n${ciJob} |  6 fail\n${ciJob} | Exited with code 1\n`

  expect(parseTestSummary(log)).toMatchObject({ bun_tests_passed: 9, bun_tests_failed: 6 })
})

test('counts the bun tests that share a runner with vitest', () => {
  const runners = 'bun run test:runners |'
  const log = `${runners}  1183 pass\n${runners}  2 skip\n${runners}  1 fail\n${runners}       Tests  7 passed (7)\n`

  expect(parseTestSummary(log)).toMatchObject({
    bun_tests_passed: 1183,
    bun_tests_skipped: 2,
    bun_tests_failed: 1,
    vitest_tests_passed: 7
  })
})

test('counts failures in a log whose summary lines are interleaved with error output', async () => {
  expect(parseTestSummary(await fixture('quality-08c-failing.txt'))).toMatchObject({
    vitest_files_failed: 114,
    vitest_files_passed: 441,
    vitest_tests_failed: 301,
    vitest_tests_skipped: 286,
    vitest_duration_ms: 920900
  })
})

test('accepts a run whose only nonzero exit is vitest reporting a failing test', async () => {
  expect(testRunProblems(await flakeLog(), testScript)).toEqual([])
})

test('rejects a run where a bun test package aborted before its summary', async () => {
  const aborted = (await flakeLog())
    .split('\n')
    .filter(line => !line.startsWith(npmRelease) || line.endsWith('Exited with code 0'))
    .join('\n')
    .replace(`${npmRelease} Exited with code 0`, `${npmRelease} Exited with code 1`)
    .replace(/\| Done in 4\.75s/, '| Exited with code 1')

  expect(testRunProblems(aborted, testScript)).toEqual([
    '@kitman/npm-release test exited 1 without a failing test',
    `${packages} exited 1 without a failing test`
  ])
})

test('rejects a run where the generated-contract check failed', async () => {
  const failed = (await flakeLog()).replace('| Done in 1.10s', '| Exited with code 1')

  expect(testRunProblems(failed, testScript)).toEqual([
    'bun apps/api/scripts/generate-code-mode-contracts.ts --check exited 1 without a failing test'
  ])
})

test('rejects a vitest exit with no failing test, such as an unhandled error', async () => {
  const errored = (await flakeLog())
    .replace('Test Files  1 failed | 553 passed', 'Test Files  554 passed')
    .replace('Tests  1 failed | 4324 passed', 'Tests  4325 passed')

  expect(testRunProblems(errored, testScript)).toEqual([`${vitest} exited 1 without a failing test`])
})

test('rejects a run where a runner never finished', async () => {
  const unfinished = (await flakeLog())
    .split('\n')
    .filter(line => !line.startsWith(vitest))
    .join('\n')

  expect(testRunProblems(unfinished, testScript)).toEqual([`${vitest} did not finish`])
})

test('rejects a vitest run whose failed file has no failing test, such as a suite that failed to load', async () => {
  const suiteFailed = (await flakeLog()).replace('Tests  1 failed | 4324 passed', 'Tests  4324 passed')

  expect(testRunProblems(suiteFailed, testScript)).toEqual([`${vitest} exited 1 without a failing test`])
})

test('rejects a failed suite even when another test failed too', async () => {
  const suiteFailed = (await flakeLog()).replace(
    'Test Files  1 failed | 553 passed',
    `⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯\n${vitest} | Test Files  2 failed | 552 passed`
  )

  expect(testRunProblems(suiteFailed, testScript)).toEqual([`${vitest} reported a failed suite or an unhandled error`])
})

test('rejects a vitest unhandled error beside a failing test', async () => {
  const errored = (await flakeLog()).replace(
    'Tests  1 failed | 4324 passed | 3 skipped (4328)',
    `Tests  1 failed | 4324 passed | 3 skipped (4328)\n${vitest} |      Errors  1 error`
  )

  expect(testRunProblems(errored, testScript)).toEqual([`${vitest} reported a failed suite or an unhandled error`])
})

test('rejects a bun test package that reported an unhandled error', async () => {
  const errored = (await flakeLog()).replace(`${npmRelease}  0 fail`, `${npmRelease}  0 fail\n${npmRelease}  1 error`)

  expect(testRunProblems(errored, testScript)).toEqual([
    '@kitman/npm-release test reported a failed suite or an unhandled error',
    `${packages} reported a failed suite or an unhandled error`
  ])
})
