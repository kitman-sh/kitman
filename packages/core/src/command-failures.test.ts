import { describe, expect, test } from 'vitest'
import { noFailuresSeen, seeFailures } from './command-failures'

const besidesTests = (...lines: readonly string[]) => lines.reduce(seeFailures, noFailuresSeen).besidesTests

const vitestFails = [
  '$ bun --bun vitest run',
  ' FAIL   @kitman-sh/cli  src/runner-update.test.ts > the Runner updater > drains at once',
  'TestTimeoutError: Test timed out in 30000ms.',
  'error: "vitest" exited with code 1',
  'error: script "test:vitest" exited with code 1'
]

describe('seeFailures', () => {
  test('takes the commands that ran a failed test, and those around them, for the test’s', () => {
    expect(besidesTests(...vitestFails, 'error: script "test" exited with code 1')).toBe(false)
    expect(besidesTests('$ bun test', '(fail) adds [5.00ms]', 'error: script "test" exited with code 1')).toBe(false)
    expect(besidesTests('> app@1.0.0 test', '✗ adds', ' FAIL  a.test.ts > adds', ' ELIFECYCLE  Command failed.')).toBe(
      false
    )
  })

  test('reads each command’s lines through the prefixes of parallel, workspace and CI runners', () => {
    const vitest = 'platform:quality > bun run test:vitest | '
    const passing = 'platform:quality > bun run lint        | '

    const pipeline = [
      'platform:quality > $ bun run --parallel lint test:vitest',
      ...vitestFails.map(line => `${vitest}${line}`),
      `${passing}$ oxlint`,
      `${vitest}Exited with code 1`,
      `${passing}Exited with code 0`,
      'platform:quality > error: script "test:suites" exited with code 1',
      'platform:quality finished in 10 min  FAIL 1',
      ' FAIL  platform:quality'
    ]

    expect(besidesTests(...pipeline)).toBe(false)
    expect(besidesTests(...pipeline, `${passing}Exited with code 2`)).toBe(true)
    expect(besidesTests(...pipeline, '@kitman/web typecheck: Exited with code 1')).toBe(true)
    expect(besidesTests(...pipeline, `${passing}Signaled: SIGKILL`)).toBe(true)
  })

  test('sees a command that failed before or after the tests, one after the other', () => {
    const lint = ['$ bun scripts/lint-code.ts', 'error: script "lint:code" exited with code 1']

    expect(besidesTests(...lint, ...vitestFails)).toBe(true)
    expect(besidesTests(...vitestFails, ...lint)).toBe(true)
  })

  test.each([
    'src/a.ts(3,5): error TS2322: Type string is not assignable to type number.',
    'platform:quality > src/a.ts(3,5): error TS2322: Type string is not assignable to type number.',
    'bun run typecheck | \u001B[96msrc/a.ts\u001B[0m:\u001B[93m3\u001B[0m:\u001B[93m5\u001B[0m - \u001B[91merror\u001B[0m\u001B[90m TS2322: \u001B[0mNo.',
    'error TS5083: Cannot read file tsconfig.json.',
    'Found 2 errors in the same file, starting at: src/a.ts:3',
    'bun run lint | Found 0 warnings and 1 error.',
    '✖ 3 problems (1 error, 2 warnings)',
    'Format issues found in above 2 files.',
    'error: could not compile `app` (lib) due to 2 previous errors; 1 warning emitted',
    'error: aborting due to 1 previous error',
    './main.go:12:2: fmt.Printf format %d has arg name of wrong type string',
    'vet: ./main.go:12:2: undefined: name',
    'ERROR: Coverage for lines (71.2%) does not meet global threshold (80%)',
    'Jest: "global" coverage threshold for lines (80%) not met: 71.2%',
    '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
    '     Errors  1 error',
    '# Unhandled error between tests',
    ' 1 error'
  ])('sees an error outside the tests: %s', line => {
    expect(besidesTests(...vitestFails, line)).toBe(true)
  })

  test.each([
    'Found 3 warnings and 0 errors.',
    ' 0 errors',
    '    main_test.go:12: waits for the server',
    '(pass) reads a line > error TS2322: Type string',
    '@kitman/core test:  ✓ names it > error: script "lint" exited with code 1',
    'bun run lint | Exited with code 0'
  ])('takes no other line for one: %s', line => {
    expect(besidesTests(...vitestFails, line)).toBe(false)
  })
})
