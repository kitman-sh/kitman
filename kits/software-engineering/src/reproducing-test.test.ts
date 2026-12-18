import { describe, expect, it } from 'bun:test'
import type { VerifyResult } from '@kitman-sh/sdk/loop'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { boundCheck, boundTest, changedCheck, rebound, relocated, runningCheck } from './reproducing-test'

const bound = (command: string) => boundTest({ name: 'a', command })

describe('the test a reproducing check is bound to', () => {
  it('is its file and the title it filters on, whatever the check is named', () => {
    expect(
      boundTest({
        name: 'runner-update:queued-run-during-drain',
        command:
          "bun run test:vitest apps/cli/src/runner-update.test.ts -t 'a Runner with a long Run and a queued Run updates without the queued Run waiting for the long one'"
      })
    ).toEqual({
      file: 'apps/cli/src/runner-update.test.ts',
      title: 'a Runner with a long Run and a queued Run updates without the queued Run waiting for the long one'
    })
  })

  it('reads the title filters of other runners, given as one word or two', () => {
    expect(bound('bunx vitest run src/a.test.ts --testNamePattern="locale key"')).toEqual({
      file: 'src/a.test.ts',
      title: 'locale key'
    })
    expect(bound('pytest tests/test_cache.py -k locale')).toEqual({ file: 'tests/test_cache.py', title: 'locale' })
    expect(bound('npx playwright test e2e/login.spec.ts --grep "signs in"')).toEqual({
      file: 'e2e/login.spec.ts',
      title: 'signs in'
    })
  })

  it('is none for a check that names no single test file or no title', () => {
    expect(bound('bun run test')).toBeUndefined()
    expect(bound('bun run test:vitest src/regression.test.ts')).toBeUndefined()
    expect(bound('bunx vitest --run src/cache.test.ts')).toBeUndefined()
    expect(bound("bun test src/a.test.ts src/b.test.ts -t 'x'")).toBeUndefined()
  })

  it('is none for a title filter that names no single title', () => {
    expect(bound("bun test src/a.test.ts -t ''")).toBeUndefined()
    expect(bound('bunx vitest run src/a.test.ts --testNamePattern=""')).toBeUndefined()
    expect(bound('bun test src/a.test.ts -t --bail')).toBeUndefined()
    expect(bound("bun test src/a.test.ts -t 'a' -t 'b'")).toBeUndefined()
  })

  it('reads a quoted title that starts as a flag does as the title', () => {
    expect(bound("bun test src/cli.test.ts -t '--dry-run skips writes'")).toEqual({
      file: 'src/cli.test.ts',
      title: '--dry-run skips writes'
    })
  })

  it('is none for a command that runs more than one command', () => {
    expect(bound("bun test src/a.test.ts -t 'x' || true")).toBeUndefined()
    expect(bound("bun test src/a.test.ts -t 'x' && bun test")).toBeUndefined()
    expect(bound("bun test src/a.test.ts -t 'x'; true")).toBeUndefined()
    expect(bound("bun test src/a.test.ts -t 'x' | tee out.log")).toBeUndefined()
    expect(bound("bun test src/a.test.ts -t 'x' &")).toBeUndefined()
  })

  it('reads redirections and operators quoted in the title as part of one command', () => {
    expect(bound("bun test src/a.test.ts -t 'x' 2>&1")).toEqual({ file: 'src/a.test.ts', title: 'x' })
    expect(bound("bun test src/a.test.ts -t 'x' > test-output.txt")).toEqual({ file: 'src/a.test.ts', title: 'x' })
    expect(bound("bun test src/a.test.ts -t 'drains; then && updates'")).toEqual({
      file: 'src/a.test.ts',
      title: 'drains; then && updates'
    })
  })

  it("keeps vitest's --run flag apart from the title filter", () => {
    expect(bound("bunx vitest --run src/cache.test.ts -t 'locale key'")).toEqual({
      file: 'src/cache.test.ts',
      title: 'locale key'
    })
  })

  it('reads the file from neither the title nor the values of package, config and setup flags', () => {
    expect(bound("bun test src/cache.test.ts -t 're-binds src/cache.test.ts'")).toEqual({
      file: 'src/cache.test.ts',
      title: 're-binds src/cache.test.ts'
    })
    expect(bound("bun test -t 'loads foo.test.ts'")).toBeUndefined()
    expect(bound("bun --filter @kitman/test-utils test --config vitest.test.config.ts src/a.test.ts -t 'x'")).toEqual({
      file: 'src/a.test.ts',
      title: 'x'
    })
    expect(bound("bun test --preload ./test-setup.ts src/a.test.ts -t 'x'")).toEqual({
      file: 'src/a.test.ts',
      title: 'x'
    })
    expect(bound("bunx vitest run --setupFiles ./tests/setup.ts src/a.test.ts -t 'x'")).toEqual({
      file: 'src/a.test.ts',
      title: 'x'
    })
  })

  it('reads a test file whose module name holds .config., but not a runner config', () => {
    expect(bound("bunx vitest run apps/web/app/app.config.test.ts -t 'x'")).toEqual({
      file: 'apps/web/app/app.config.test.ts',
      title: 'x'
    })
    expect(bound("bunx vitest run apps/web/app/app.config.nuxt.test.ts -t 'x'")).toEqual({
      file: 'apps/web/app/app.config.nuxt.test.ts',
      title: 'x'
    })
    expect(bound("bunx vitest run vitest.test.config.ts -t 'x'")).toBeUndefined()
  })

  it("reads a pytest node id as the test's file and title", () => {
    expect(bound('pytest tests/test_cache.py::test_locale')).toEqual({
      file: 'tests/test_cache.py',
      title: 'test_locale'
    })
  })

  it("reads a go test's package as its file and its -run pattern as its title", () => {
    expect(bound("go test ./pkg/cache -run '^TestLocale$'")).toEqual({ file: './pkg/cache', title: '^TestLocale$' })
    expect(bound('go test -count 1 -run=^TestLocale$ ./pkg/cache')).toEqual({
      file: './pkg/cache',
      title: '^TestLocale$'
    })
    expect(bound("go test ./... -run '^TestLocale$'")).toBeUndefined()
    expect(bound('go test ./pkg/cache')).toBeUndefined()
    expect(bound("go test ./pkg/cache ./pkg/store -run '^TestLocale$'")).toBeUndefined()
  })

  it('reads no test file from the program it runs, the shell running it or the environment set before it', () => {
    expect(bound("./scripts/run-tests.sh jobs ./scripts/jobs.test.ts -t 'runs a job'")).toEqual({
      file: './scripts/jobs.test.ts',
      title: 'runs a job'
    })
    expect(bound("CI=1 ./scripts/run-tests.sh jobs ./scripts/jobs.test.ts -t 'runs a job'")).toEqual({
      file: './scripts/jobs.test.ts',
      title: 'runs a job'
    })
    expect(bound("bash ./scripts/run-tests.sh jobs ./scripts/jobs.test.ts -t 'runs a job'")).toEqual({
      file: './scripts/jobs.test.ts',
      title: 'runs a job'
    })
    expect(bound("bash -e ./scripts/run-tests.sh jobs -t 'runs a job'")).toBeUndefined()
    expect(bound("./scripts/run-tests.sh jobs -t 'runs a job'")).toBeUndefined()
  })

  it('keeps a backslash in double quotes that the shell keeps', () => {
    expect(bound('bun test src/a.test.ts -t "foo \\(bar\\) \\"q\\""')?.title).toBe('foo \\(bar\\) "q"')
  })
})

describe('a reproducing check re-bound', () => {
  it('runs in the directory given, and in the root for a dot', () => {
    const check = { name: 'a', command: 'x', workingDirectory: 'apps/cli' }

    expect(rebound(check, { command: 'y', workingDirectory: 'apps/web' })).toEqual({
      name: 'a',
      command: 'y',
      workingDirectory: 'apps/web'
    })
    expect(rebound(check, { command: 'y', workingDirectory: '.' })).toEqual({ name: 'a', command: 'y' })
  })

  it('is changed only when it runs another command or directory', () => {
    const check = { name: 'a', command: 'x', workingDirectory: 'apps/cli' }

    expect(changedCheck(check, { ...check })).toBeUndefined()
    expect(changedCheck(check, { name: 'a', command: 'x' })).toEqual({ name: 'a', command: 'x' })
  })
})

describe('a reproducing check bound where it is written', () => {
  const ask =
    (command: string, workingDirectory = '.') =>
    () =>
      Effect.succeed({ command, workingDirectory })

  it('is kept when it runs one test', async () => {
    const check = { name: 'a', command: "bun test src/a.test.ts -t 'x'" }

    expect(await Effect.runPromise(boundCheck('s', check, () => Effect.die('asked')))).toEqual(check)
  })

  it('is asked for again once when it runs no single test, in the directory given', async () => {
    const check = { name: 'a', command: 'bun run test', workingDirectory: 'apps/cli' }

    expect(await Effect.runPromise(boundCheck('s', check, ask("bun test src/a.test.ts -t 'x'", 'apps/cli')))).toEqual({
      name: 'a',
      command: "bun test src/a.test.ts -t 'x'",
      workingDirectory: 'apps/cli'
    })
    expect(
      await Effect.runPromise(boundCheck('s', check, ask("bun run test:vitest apps/cli/src/a.test.ts -t 'x'")))
    ).toEqual({ name: 'a', command: "bun run test:vitest apps/cli/src/a.test.ts -t 'x'" })
  })

  it('is refused, saying why, when asked again it still runs no single test', async () => {
    const exit = await Effect.runPromiseExit(
      boundCheck('reproduced', { name: 'a', command: 'bun run test' }, ask('bun run test:vitest src/a.test.ts'))
    )

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      step: 'reproduced',
      code: 'step_refused',
      reason: expect.stringContaining('does not name one test file and filter on one exact title')
    })
  })
})

describe('a reproducing check run where it is written', () => {
  const check = { name: 'a', command: "bun test src/a.test.ts -t 'old'" }
  const moved = { name: 'a', command: "bun test src/b.test.ts -t 'new'" }

  const result = (ran: typeof check, notStarted: boolean): VerifyResult => ({
    revision: 'head',
    tree: 'head',
    passed: !notStarted,
    checks: [
      {
        ...ran,
        status: 'passed',
        preExisting: false,
        durationMs: 0,
        evidenceId: 'e',
        suggested: true,
        ...(notStarted ? { notStarted } : undefined)
      }
    ]
  })

  const runs: (readonly [string, string])[] = []

  const run = (runsNone: (ran: typeof check) => boolean) => (attempt: 'first' | 'again', ran: typeof check) =>
    Effect.sync(() => {
      runs.push([attempt, ran.command])

      return result(ran, runsNone(ran))
    })

  const asked = (command: string) => (name: string) =>
    name === 'relocate' ? Effect.succeed({ command, workingDirectory: '.' }) : Effect.die('asked to ' + name)

  it('is kept, run once, when its test runs', async () => {
    runs.length = 0

    expect(
      await Effect.runPromise(
        runningCheck(
          's',
          check,
          () => Effect.die('asked'),
          run(() => false)
        )
      )
    ).toEqual(check)
    expect(runs).toEqual([['first', check.command]])
  })

  it('is kept, not re-bound, when the workspace is back at the base tree, where its test never was', async () => {
    runs.length = 0

    expect(
      await Effect.runPromise(
        runningCheck(
          's',
          check,
          () => Effect.die('asked'),
          (attempt, ran) =>
            Effect.sync(() => {
              runs.push([attempt, ran.command])

              return { ...result(ran, true), unchanged: true }
            })
        )
      )
    ).toEqual(check)
    expect(runs).toEqual([['first', check.command]])
  })

  it('is re-bound by the agent when its test ran no more, and run again where it is now', async () => {
    runs.length = 0

    expect(
      await Effect.runPromise(
        runningCheck(
          's',
          check,
          asked(moved.command),
          run(ran => ran.command === check.command)
        )
      )
    ).toEqual(moved)
    expect(runs).toEqual([
      ['first', check.command],
      ['again', moved.command]
    ])
  })

  it('is refused, saying the test moved or is gone, when re-bound it still runs no test', async () => {
    const exit = await Effect.runPromiseExit(
      relocated(
        'fixed',
        check,
        'the workspace',
        asked(moved.command),
        run(() => true)
      )
    )

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      step: 'fixed',
      code: 'step_refused',
      reason: expect.stringContaining('ran no test on the workspace, nor did it re-bound')
    })
  })

  it('is refused when re-bound to no single test, before it runs again', async () => {
    runs.length = 0

    const exit = await Effect.runPromiseExit(
      relocated(
        'fixed',
        check,
        'the workspace',
        asked('bun test src/b.test.ts'),
        run(() => true)
      )
    )

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      reason: expect.stringContaining('does not name one test file and filter on one exact title')
    })
    expect(runs).toEqual([])
  })
})
