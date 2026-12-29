import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Fiber from 'effect/Fiber'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientError from 'effect/http/HttpClientError'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as TestClock from 'effect/testing/TestClock'
import { workUnitProcessEnvironment } from '../packages/agent-runtime/src/step-processes'
import { ScriptError } from './script'
import { isVerifyRun, testProven } from './test-proven'

const commit = 'a'.repeat(40)

const other = 'b'.repeat(40)

const queued = {
  path: '.github/workflows/ci.yml',
  event: 'merge_group',
  head_sha: commit,
  check_suite_id: 7,
  html_url: 'https://github.com/kitman-sh/kitman/actions/runs/1'
}

const passed = { name: 'platform', head_sha: commit, status: 'completed', conclusion: 'success' }

type Answers = {
  readonly runs?: readonly unknown[]
  readonly checks?: readonly unknown[]
  readonly answer?: (url: string) => Effect.Effect<Response>
  readonly changed?: string
  readonly suite?: number
  readonly workUnits?: string | undefined
  /** Whether git finds the commit on `origin/master`. */
  readonly onMaster?: boolean
}

/** The `KITMAN_WORK_UNIT` of a check of the work `id`, as the Runner gives it, in a Runner that `outer` started. */
const workUnitsOf = (id: string, outer: Readonly<Record<string, string>> = {}) =>
  workUnitProcessEnvironment('runner', 'check-1', workUnitProcessEnvironment('runner', id, outer)).KITMAN_WORK_UNIT

const verifyRun = workUnitsOf('verify-run-1')

const verification = workUnitsOf('01a2bed4-fd32-7159-af33-b6c8d37770ca')

/** Runs the check in a checkout at `commit`, where the whole suite exits with `suite`. */
const checked = ({ runs = [], checks = [], answer, changed = '', suite = 3, workUnits, onMaster = true }: Answers) =>
  Effect.gen(function* () {
    const asked: string[] = []
    let ranWhole = false
    let ranAffected = false

    const github = HttpClient.make((request, url) => {
      asked.push(url.href)

      return Effect.map(
        answer?.(url.href) ??
          Effect.succeed(
            Response.json(url.pathname.endsWith('/actions/runs') ? { workflow_runs: runs } : { check_runs: checks })
          ),
        response => HttpClientResponse.fromWeb(request, response)
      )
    })

    const exitCode = yield* testProven({
      git: (...args) =>
        args[0] === 'merge-base' && !onMaster
          ? Effect.fail(new ScriptError({ message: 'git exited with 1' }))
          : Effect.succeed(args[0] === 'status' ? changed : commit),
      workUnits,
      runAffected: Effect.sync(() => {
        ranAffected = true

        return 9
      }),
      runWhole: Effect.sync(() => {
        ranWhole = true

        return suite
      })
    }).pipe(Effect.provideService(HttpClient.HttpClient, github))

    return { exitCode, ranWhole, ranAffected, asked }
  })

describe('test:proven', () => {
  it.effect('runs nothing where the merge queue passed the required check on this commit', () =>
    Effect.gen(function* () {
      const { exitCode, ranWhole, asked } = yield* checked({ runs: [queued], checks: [passed] })

      expect({ exitCode, ranWhole }).toEqual({ exitCode: 0, ranWhole: false })
      expect(asked).toEqual([
        `https://api.github.com/repos/kitman-sh/kitman/actions/runs?head_sha=${commit}&event=merge_group&per_page=100`,
        'https://api.github.com/repos/kitman-sh/kitman/check-suites/7/check-runs?check_name=platform&filter=latest'
      ])
    })
  )

  it.effect.each([
    ['there is no run', {}],
    ['the run is of a pull request', { runs: [{ ...queued, event: 'pull_request' }], checks: [passed] }],
    ['the run is of another commit', { runs: [{ ...queued, head_sha: other }], checks: [passed] }],
    ['the run is of another workflow', { runs: [{ ...queued, path: '.github/workflows/x.yml' }], checks: [passed] }],
    ['the run has no such check', { runs: [queued] }],
    ['another check passed', { runs: [queued], checks: [{ ...passed, name: 'lint' }] }],
    ['the check failed', { runs: [queued], checks: [{ ...passed, conclusion: 'failure' }] }],
    ['the check was skipped', { runs: [queued], checks: [{ ...passed, conclusion: 'skipped' }] }],
    ['the check still runs', { runs: [queued], checks: [{ ...passed, status: 'in_progress', conclusion: null }] }],
    ['the check is of another commit', { runs: [queued], checks: [{ ...passed, head_sha: other }] }]
  ] as const)('runs the whole suite, and exits as it does, when %s', ([, answers]) =>
    Effect.gen(function* () {
      expect(yield* checked(answers)).toMatchObject({ exitCode: 3, ranWhole: true })
    })
  )

  it.effect('takes a later run that passed over one that did not', () =>
    Effect.gen(function* () {
      const outcome = yield* checked({
        answer: url =>
          Effect.succeed(
            Response.json(
              url.includes('/actions/runs')
                ? { workflow_runs: [{ ...queued, check_suite_id: 6 }, queued] }
                : { check_runs: [url.includes('/check-suites/7/') ? passed : { ...passed, conclusion: 'failure' }] }
            )
          )
      })

      expect(outcome).toMatchObject({ exitCode: 0, ranWhole: false })
    })
  )

  it.effect('asks nothing of a checkout with uncommitted changes', () =>
    Effect.gen(function* () {
      const outcome = yield* checked({ runs: [queued], checks: [passed], changed: '?? new.test.ts' })

      expect(outcome).toEqual({ exitCode: 3, ranWhole: true, ranAffected: false, asked: [] })
    })
  )

  it.effect.each([
    ['refuses for its rate limit', () => Effect.succeed(Response.json({ message: 'rate limit' }, { status: 403 }))],
    ['fails', () => Effect.succeed(new Response('oops', { status: 502 }))],
    ['answers something else', () => Effect.succeed(new Response('<html>'))]
  ] as const)('passes on the suite alone when GitHub %s', ([, answer]) =>
    Effect.gen(function* () {
      expect(yield* checked({ answer, suite: 0 })).toMatchObject({ exitCode: 0, ranWhole: true })
      expect(yield* checked({ answer, suite: 1 })).toMatchObject({ exitCode: 1, ranWhole: true })
    })
  )

  it.effect('passes on the suite alone when GitHub cannot be reached', () =>
    Effect.gen(function* () {
      const unreachable = HttpClient.make(request =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: 'refused' })
          })
        )
      )

      const exitCode = yield* testProven({
        git: () => Effect.succeed(''),
        runWhole: Effect.succeed(5),
        runAffected: Effect.die('ran the short one'),
        workUnits: undefined
      }).pipe(Effect.provideService(HttpClient.HttpClient, unreachable))

      expect(exitCode).toBe(5)
    })
  )

  it.effect('stops waiting for GitHub, and runs the suite', () =>
    Effect.gen(function* () {
      const running = yield* Effect.forkChild(checked({ answer: () => Effect.never }))
      yield* TestClock.adjust('20 seconds')

      expect(yield* Fiber.join(running)).toMatchObject({ exitCode: 3, ranWhole: true })
    })
  )

  it.effect('runs the suite when git cannot tell the commit', () =>
    Effect.gen(function* () {
      const exitCode = yield* testProven({
        git: () => Effect.fail(new ScriptError({ message: 'git exited with 128' })),
        runWhole: Effect.succeed(4),
        runAffected: Effect.die('ran the short one'),
        workUnits: verification
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('asked'))
        )
      )

      expect(exitCode).toBe(4)
    })
  )
})

describe('test:proven in a `kitman verify run`', () => {
  it.effect.each([
    ['the commit is not on master', { onMaster: false }],
    ['the checkout has uncommitted changes', { changed: ' M a.ts' }]
  ] as const)('runs the tests nearest the change, and asks GitHub nothing, when %s', ([, answers]) =>
    Effect.gen(function* () {
      expect(yield* checked({ ...answers, workUnits: verifyRun, runs: [queued], checks: [passed] })).toEqual({
        exitCode: 9,
        ranWhole: false,
        ranAffected: true,
        asked: []
      })
    })
  )

  it.effect('does as a Verification on a clean commit of master', () =>
    Effect.gen(function* () {
      const proven = { workUnits: verifyRun, runs: [queued], checks: [passed] }

      expect(yield* checked(proven)).toMatchObject({ exitCode: 0, ranWhole: false, ranAffected: false })
      expect(yield* checked({ workUnits: verifyRun })).toMatchObject({ ranWhole: true, ranAffected: false })
    })
  )

  it.effect('is told from the id that the Runner gives it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const executor = `${import.meta.dirname}/../packages/agent-runtime/src/verification-executor.ts`

      expect(yield* fs.readFileString(executor)).toContain('const id = `verify-run-${')
      expect(isVerifyRun(verifyRun)).toBe(true)
      expect(isVerifyRun(workUnitsOf('verify-run-2', { KITMAN_WORK_UNIT: 'outer' }))).toBe(true)
    }).pipe(Effect.provide(BunServices.layer))
  )
})

// A Release takes a pass that a Verification stored for the same tree, on any branch, as its own proof.
describe('test:proven in a Verification, a Release gate among them', () => {
  const states = [
    ['on master', {}],
    ['on a commit that is not on master, as a feature branch or a Mission is', { onMaster: false }],
    ['with uncommitted changes', { changed: ' M a.ts' }]
  ] as const

  const callers = [
    ['a Verification', verification],
    [
      'a Verification of a Runner that a `kitman verify run` started',
      workUnitsOf('work-1', { KITMAN_WORK_UNIT: verifyRun })
    ],
    ['nothing Kitman names', undefined],
    ['an empty name', '']
  ] as const

  it.effect.each(
    callers.flatMap(([caller, workUnits]) =>
      states.map(([state, answers]) => [caller, state, { ...answers, workUnits }] as const)
    )
  )('never gets the short run: %s, %s', ([, , answers]) =>
    Effect.gen(function* () {
      expect(yield* checked(answers)).toMatchObject({ exitCode: 3, ranWhole: true, ranAffected: false })
    })
  )
})
