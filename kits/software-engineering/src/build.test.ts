import { describe, expect, it } from 'bun:test'
import {
  agent,
  type CallableLoop,
  capabilitiesOf,
  defineLoop,
  type followUp,
  type FollowUpResult,
  FollowUpRequest,
  scriptedFailure,
  StepFailed,
  testLoop,
  type ApproveChangeRequestResult,
  type TestLoopScript,
  type NoteRequest,
  type WriteBackRequest,
  type ChangeRequestResult,
  type SplitOffRequest,
  type SplitOffResult,
  type Finding,
  type MergedFinding,
  type Rebuttal,
  type RebuttalVerdict,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import { TestClock } from 'effect/testing'
import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import * as kit from '../kitman.config'
import build, { SuggestedCheck } from './build'
import { type BuildOutput, isNothingToDo } from './build-schemas'
import { loops } from './index'
import reviewLoop from './review'
import { checkFindings } from './change-request-body'

/** Whether `effect` stays open on `unanswered: { waits: true }` after `hours` hours on `TestClock`. */
const stillWaiting = <A, E>(effect: Effect.Effect<A, E>, hours = 5) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect)

    for (let hour = 0; hour < hours && running.pollUnsafe() === undefined; hour++) {
      yield* Effect.provideService(Effect.sleep(1), Clock.Clock, Clock.Clock.defaultValue())
      yield* TestClock.adjust('1 hour')
    }

    const waiting = running.pollUnsafe() === undefined

    yield* Fiber.interrupt(running)

    return waiting
  }).pipe(Effect.provide(TestClock.layer()))

/** The Output of a Build that opened a ChangeRequest. */
const changed = (output: BuildOutput) => {
  if (isNothingToDo(output)) throw new Error(`The Build had nothing to do: ${output.summary}`)

  return output
}

/** A Build that continues no earlier Run's ChangeRequest. */
const buildContext = { continuing: undefined }

const finding = (severity: Finding['severity'], file: string, line: number, detail: string) => ({
  severity,
  file,
  line,
  detail
})

const merged = (severity: Finding['severity'], file: string, line: number, detail: string) => ({
  id: `${file}:${line}`,
  ...finding(severity, file, line, detail),
  seats: ['correctness']
})

const check = (name: string, status: 'passed' | 'failed') => ({
  name,
  command: `bun run ${name}`,
  status,
  preExisting: false,
  durationMs: 1200,
  evidenceId: `evidence-${name}-${status}`
})

const regression = {
  name: 'regression',
  command: "bun run test:vitest src/regression.test.ts -t 'totals keep their currency'"
}

const verified = (revision: string, checks: VerifyResult['checks']): VerifyResult => ({
  revision,
  tree: `tree-${revision}`,
  passed: checks.every(entry => entry.status === 'passed'),
  checks
})

const passing = (revision: string) => verified(revision, [check('test', 'passed')])

const met = { met: true, unmet: [] }

const review = (
  findings: readonly MergedFinding[],
  verdicts: readonly RebuttalVerdict[] = [],
  scope: { readonly met: boolean; readonly unmet: readonly string[] } = met
) => ({
  summary: 'Reviewed.',
  findings,
  dropped: [],
  followUps: [],
  verdicts,
  blocking: findings.some(entry => entry.severity !== 'minor'),
  artifactId: 'findings',
  scope
})

const implemented = { title: 'Cache sessions per locale', summary: 'Keyed the cache by locale', claims: ['Tests pass'] }

const fixed = (rebuttals: readonly Rebuttal[] = []) => ({
  summary: 'Fixed the key',
  claims: ['Lint passes'],
  rebuttals
})

/** Records what the ChangeRequest Activity was asked to open, and what was written back. */
const host = () => {
  const opened: { readonly title: string; readonly body: string }[] = []
  const written: (typeof WriteBackRequest.Type)[] = []
  const noted: (typeof NoteRequest.Type)[] = []

  const approvals: { readonly changeRequestId: string; readonly head: string; readonly review?: string }[] = []

  const result: ChangeRequestResult = { id: 'cr-1', number: '7', url: 'https://code.example/acme/app/pull/7' }

  return {
    opened,
    written,
    noted,
    approvals,
    activities: {
      mergeChangeRequest: {
        approve: (request: (typeof approvals)[number]) =>
          Effect.sync(() => {
            approvals.push({
              changeRequestId: request.changeRequestId,
              head: request.head,
              ...(request.review === undefined ? undefined : { review: request.review })
            })

            return { approved: true as const, reviewId: 'review-1' }
          })
      },
      changeRequest: {
        run: (request: (typeof opened)[number]) => Effect.sync(() => void opened.push(request)).pipe(Effect.as(result))
      },
      writeBack: { run: (request: (typeof written)[number]) => Effect.sync(() => void written.push(request)) },
      note: { run: (request: (typeof noted)[number]) => Effect.sync(() => void noted.push(request)) }
    }
  }
}

/** Builds here leave the ChangeRequest open unless a test lands it. */
const words = { words: 'Cache sessions per locale', outcome: 'feature', land: false }

/** The target branch's commit each base sync reports it read. */
const targetHead = 'a'.repeat(40)

const upToDate = { status: 'up_to_date', base: targetHead } as const

/** Each round merges the target branch in first; nothing to take unless a test says otherwise. */
const synced = {
  sync: upToDate,
  'rallied/reviewed/sync': upToDate,
  'rallied/reviewed#2/sync': upToDate,
  'rallied/reviewed#3/sync': upToDate,
  'rallied/reviewed#4/sync': upToDate
}

describe('a check an agent suggests', () => {
  it('takes only a name a verification can have, so submit_output refuses the rest', () => {
    const valid = Schema.is(SuggestedCheck)

    expect(valid({ name: 'unit-tests', command: 'bun test' })).toBe(true)
    expect(valid({ name: 'vitest (mcp + sdk)', command: 'bun test' })).toBe(false)
    expect(JSON.stringify(Schema.toJsonSchemaDocument(SuggestedCheck))).toContain('"pattern"')
  })
})

describe("the length limits on the implementer's agent-written text", () => {
  it('bound the summary at 3,000 characters, and each claim and criterion answer at 400', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(run.agentLaunches.find(launch => launch.step === 'implemented/implement')?.output).toMatchObject({
          properties: {
            summary: { maxLength: 3000 },
            claims: { items: { maxLength: 400 } },
            criteria: { anyOf: [{ items: { properties: { detail: { maxLength: 400 } } } }, { type: 'null' }] }
          }
        })
      })
    ))
})

/** What verify found when the checkout lacks the runner the reproducing check starts. */
const lackingRunner = (command: string) =>
  verified('r1', [
    {
      ...check('regression', 'failed'),
      command,
      outputTail: 'bash: line 1: vitest: command not found',
      suggested: true,
      notStarted: true,
      couldNotStart: true
    }
  ])

describe('build', () => {
  it('runs no bun or npm command on a Go repository: it runs its checks by name and prompts with no stack tool', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()
        const goTest = { ...check('test', 'passed'), command: 'go test ./...' }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': verified('r1', [goTest]) },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        const stackTool = /\b(?:bunx?|npm|npx|pnpm|yarn)\b/u

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.commandLaunches).toEqual([])
        expect(JSON.stringify(run.verifyLaunches)).not.toMatch(stackTool)

        for (const launch of run.agentLaunches) expect(launch.prompt).not.toMatch(stackTool)

        expect(opened[0]?.body).toContain('| test | `go test ./...` | passed |')
        expect(opened[0]?.body).not.toMatch(stackTool)
      })
    ))

  it('opens the ChangeRequest with the evidence, the claims and nothing unsettled after a clean first round', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, written, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(run.result).toEqual(
          Exit.succeed({
            changeRequest: { id: 'cr-1', number: '7', url: 'https://code.example/acme/app/pull/7' },
            revision: 'r1',
            tree: 'tree-r1',
            settled: true,
            unsettled: [],
            rounds: 1,
            stopped: 'settled',
            criteria: [],
            scope: met,
            blockingCounts: [0],
            approval: { approved: true, reviewId: 'review-1' },
            next: { changeRequestId: 'cr-1' }
          })
        )
        const implementing = run.agentLaunches.find(launch => launch.step === 'implemented/implement')

        expect(implementing?.skill).toBe('implement')
        expect(implementing?.prompt).toContain('Leave your changes uncommitted: the Run owns the branch.')
        expect(implementing?.prompt).toContain('Skip its final code-review')
        expect(opened).toHaveLength(1)
        expect(opened[0]?.title).toBe('Cache sessions per locale')
        expect(opened[0]?.body).toContain('| test | `bun run test` | passed |')
        expect(opened[0]?.body).toContain('tree `tree-r1`')
        expect(opened[0]?.body).toContain('- Tests pass')
        expect(opened[0]?.body).toContain('Nothing is unsettled.')
        expect(written).toEqual([
          { milestone: 'started' },
          { milestone: 'change_request_opened', changeRequestUrl: 'https://code.example/acme/app/pull/7' }
        ])
      })
    ))

  it('settles and approves a change that skips every check for its paths, and names them in the evidence', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, approvals, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: {
            'rallied/reviewed/verify': {
              ...verified('r1', []),
              skipped: [
                { name: 'web', reason: 'paths' },
                { name: 'api', reason: 'paths' }
              ]
            }
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
          settled: true,
          unsettled: [],
          approval: { approved: true }
        })
        expect(approvals).toEqual([{ changeRequestId: 'cr-1', head: 'r1', review: 'rallied/reviewed/review' }])
        expect(opened[0]?.body).toContain('Not run, as the change touches none of their paths: `web`, `api`.')
        expect(opened[0]?.body).not.toContain('| Check | Command | Result |')
      })
    ))

  describe('a Task whose blocker another plan delivered', () => {
    const read = (state: 'landed' | 'missing') => ({
      status: 'read',
      repoBindingId: 'repo-a',
      base: { branch: 'main', revision: 'main-1' },
      blockers: [{ key: 'KIT-7', integration: 'kitman/OTHER-1/integration', state }],
      readAt: '2026-12-28T10:00:00.000Z'
    })

    const tasked = (input: { readonly revision?: string }, script: Partial<TestLoopScript>) => {
      const hosted = host()

      return Effect.map(
        testLoop(build, {
          context: buildContext,
          input: { ...words, taskId: 'task-1', ...input },
          outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [] } },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities: hosted.activities,
          ...script
        }),
        run => ({ ...hosted, run })
      )
    }

    const merge = {
      type: 'change_request.closed',
      payload: { merged: true, targetBranch: 'main', repository: 'repo-a' }
    } as const

    it('starts nothing until the change landed on its base, and says both', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* tasked(
            {},
            {
              hostSteps: {
                'blockersAwaited/baseLooked/read': read('missing'),
                'blockersAwaited/baseLooked#2/read': read('missing'),
                'blockersAwaited/baseLooked#3/read': read('landed')
              },
              // Another change merged first; then nobody told the Run of the one it waits for.
              events: { 'blockersAwaited/baseLooked/landed': merge }
            }
          )

          expect(run.steps.map(({ name }) => name).slice(0, 8)).toEqual([
            'blockersAwaited/baseLooked/read',
            'blockersAwaited/baseLooked/waiting',
            'blockersAwaited/baseLooked/landed',
            'blockersAwaited/baseLooked#2/read',
            'blockersAwaited/baseLooked#2/landed',
            'blockersAwaited/baseLooked#3/read',
            'blockersAwaited/baseLooked#3/held',
            'write-back:started'
          ])
          expect(run.hostRequests.filter(({ kind }) => kind === 'artifact')).toMatchObject([
            { request: { title: 'Waiting for KIT-7', text: expect.stringContaining('kitman/OTHER-1/integration') } },
            { request: { title: 'main has KIT-7', text: expect.stringContaining('landed on `main`') } }
          ])
          expect(Exit.isSuccess(run.result)).toBe(true)
        })
      ))

    it("waits on another plan's branch it is given until that branch has the change, not the one it is made from", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const onPlan = (state: 'behind' | 'merged_in') => ({
            status: 'read',
            repoBindingId: 'repo-a',
            base: { branch: 'kitman/PLAN-1/integration', revision: 'head-1' },
            madeFrom: { branch: 'main', revision: 'main-1' },
            blockers: [{ key: 'KIT-7', integration: 'kitman/OTHER-1/integration', state }],
            readAt: '2026-12-28T10:00:00.000Z'
          })

          const { run } = yield* tasked(
            {},
            {
              hostSteps: {
                'blockersAwaited/baseLooked/read': onPlan('behind'),
                'blockersAwaited/baseLooked#2/read': onPlan('merged_in')
              }
            }
          )

          expect(run.waits).toHaveLength(1)
          expect(run.hostRequests.find(({ kind }) => kind === 'artifact')?.request).toMatchObject({
            text: expect.stringContaining('This starts once `kitman/PLAN-1/integration` has it.')
          })
          expect(Exit.isSuccess(run.result)).toBe(true)
        })
      ))

    const from = (start: 'own_work' | 'awaited', state: 'behind' | 'missing') => ({
      ...read('missing'),
      base: { branch: 'main', revision: 'c'.repeat(40) },
      madeFrom: { branch: 'main', revision: 'main-2' },
      start,
      blockers: [{ key: 'KIT-7', integration: 'kitman/OTHER-1/integration', state }]
    })

    const revision = 'c'.repeat(40)
    const reading = 'blockersAwaited/baseLooked/read'

    it('does not wait again on a commit its plan chose, and says what that lacks', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* tasked({ revision }, { hostSteps: { [reading]: from('awaited', 'missing') } })

          expect(run.waits).toEqual([])
          expect(run.hostRequests.find(({ kind }) => kind === 'artifact')?.request).toMatchObject({
            title: expect.stringContaining('Started without KIT-7'),
            text: expect.stringContaining('kitman/OTHER-1/integration')
          })
          expect(Exit.isSuccess(run.result)).toBe(true)
        })
      ))

    it('waits on a commit a person chose, then merges in the branch the change landed on', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* tasked(
            { revision },
            {
              outputs: {
                ...synced,
                'blockers-sync': { status: 'merged', settled: [] },
                'implemented/implement': { ...implemented, criteria: [] }
              },
              hostSteps: {
                [reading]: from('own_work', 'missing'),
                'blockersAwaited/baseLooked#2/read': from('own_work', 'behind')
              }
            }
          )

          const names = run.steps.map(({ name }) => name)

          expect(run.waits).toHaveLength(1)
          expect(names.indexOf('blockers-sync')).toBeGreaterThan(names.indexOf('blockersAwaited/baseLooked#2/read'))
          expect(names.indexOf('blockers-sync')).toBeLessThan(names.indexOf('implemented/implement'))
          expect(run.hostRequests.find(({ step }) => step === 'blockers-synced')?.request).toMatchObject({
            title: 'main, which has KIT-7, is merged in',
            text: expect.stringContaining('main at cccccccccccc')
          })
          expect(Exit.isSuccess(run.result)).toBe(true)
        })
      ))

    it('fails, building nothing, when that branch cannot be merged in', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* tasked(
            { revision },
            {
              outputs: { 'blockers-sync': { status: 'conflict', files: ['src/a.ts'], reason: 'Both rewrote it' } },
              hostSteps: { [reading]: from('own_work', 'behind') }
            }
          )

          expect(run.steps.map(({ name }) => name)).not.toContain('implemented/implement')
          expect(Exit.isFailure(run.result) && Cause.pretty(run.result.cause)).toContain('conflicts on src/a.ts')
        })
      ))
  })

  it('makes its epic branch first under epic delivery, and reviews the sub-task against it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()
        const bases: unknown[] = []

        const epic = {
          taskId: 'task-epic',
          key: 'KIT-1',
          branch: 'feature/KIT-1',
          defaultBranch: 'master',
          subTasksDone: false,
          done: false
        }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, taskId: 'task-2', deliversTo: { target: 'epic_branch', layer: 'mission' }, epic },
          outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [] } },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities: {
            ...activities,
            integrationBranch: {
              run: request =>
                Effect.sync(() => {
                  bases.push(request)

                  return { repoBindingId: 'repo', branch: 'feature/KIT-1', revision: 'epic-head', created: true }
                })
            }
          }
        })

        const names = run.steps.map(step => step.name)

        expect(bases).toEqual([{ base: true }])
        expect(names.indexOf('epic-branch')).toBeLessThan(names.indexOf('implemented/implement'))
        expect(run.agentLaunches.find(launch => launch.step === 'rallied/reviewed/sync')?.prompt).toContain(
          'origin/feature/KIT-1'
        )
        expect(run.result).toMatchObject(Exit.succeed({ deliversTo: { target: 'epic_branch', layer: 'mission' } }))
      })
    ))

  it("starts on its Mission's target branch, which Kitman makes first, and merges that branch in", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, taskId: 'task-2', targetBranch: 'release/next' },
          outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [] } },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(run.steps[0]?.name).toBe('kitman:target-branch')
        expect(run.agentLaunches.find(launch => launch.step === 'rallied/reviewed/sync')).toMatchObject({
          mergeTarget: 'release/next'
        })
      })
    ))

  it("makes no epic branch while it continues an earlier Run's branch, whose ChangeRequest names its target", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://code.example/acme/app/pull/7',
              branch: 'kitman/KIT-2/run-1',
              targetBranch: 'feature/KIT-1',
              lastRunId: 'run-1',
              lastRunStatus: 'failed'
            }
          },
          input: {
            ...words,
            deliversTo: { target: 'epic_branch', layer: 'mission' },
            epic: {
              taskId: 'task-epic',
              key: 'KIT-1',
              branch: 'feature/KIT-1',
              defaultBranch: 'master',
              subTasksDone: false,
              done: false
            }
          },
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.steps.map(step => step.name)).not.toContain('epic-branch')
      })
    ))

  it('settles docs on the check that ran the documented commands', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const settled = (documented: readonly (typeof SuggestedCheck.Type)[]) =>
          Effect.map(
            testLoop(build, {
              context: buildContext,
              input: { ...words, outcome: 'docs' },
              outputs: { ...synced, 'implemented/implement': { ...implemented, documented } },
              verifications: { 'rallied/reviewed/verify': passing('r1') },
              children: { 'rallied/reviewed/review': review([]) },
              activities: host().activities
            }),
            run => Exit.isSuccess(run.result) && changed(run.result.value).settled
          )

        expect(yield* settled([{ name: 'test', command: 'bun run test' }])).toBe(true)
        expect(yield* settled([{ name: 'docs-commands', command: 'bun run docs' }])).toBe(false)
      })
    ))

  it('runs a documented command narrower than the approved check on every head, and settles on it (KIT-444)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const npmRelease = { name: 'npm-release', command: 'bun --filter @kitman/npm-release test' }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'docs' },
          outputs: { ...synced, 'implemented/implement': { ...implemented, documented: [npmRelease] } },
          verifications: {
            'rallied/reviewed/verify': verified('r1', [
              check('test', 'passed'),
              { ...check('npm-release', 'passed'), ...npmRelease }
            ])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        expect(run.verifyLaunches.map(launch => [launch.step, launch.checks, launch.extra])).toEqual([
          ['implemented/declared', [], undefined],
          ['implemented/proofs', [], [npmRelease]],
          ['rallied/reviewed/verify', undefined, [npmRelease]]
        ])
        expect(Exit.isSuccess(run.result) ? run.result.value : undefined).toMatchObject({
          settled: true,
          unsettled: []
        })
      })
    ))

  it('refuses a documented check Kitman will not run as soon as it is named, with the checks it can run (KIT-444)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const narrower = { name: 'test', command: 'bun --filter @kitman/npm-release test' }

        const refusal =
          'Already a check of this repository with another command: test. Its checks are test: `bun run test`'

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'docs' },
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, documented: [narrower] },
            'implemented/rename': { renamed: { '1': 'npm-release' } }
          },
          verifications: {
            'implemented/proofs': scriptedFailure(refusal, 'step_refused'),
            'rallied/reviewed/verify': verified('r1', [
              check('test', 'passed'),
              { ...check('npm-release', 'passed'), command: narrower.command }
            ])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        const renamed = { ...narrower, name: 'npm-release' }

        expect(run.agentLaunches.find(launch => launch.step === 'implemented/rename')?.prompt).toContain(refusal)
        expect(run.steps.map(step => step.name).indexOf('implemented/rename')).toBeLessThan(
          run.steps.map(step => step.name).indexOf('rallied/reviewed/sync')
        )
        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['implemented/declared', undefined],
          ['implemented/proofs', [narrower]],
          ['implemented/proofs-renamed', [renamed]],
          ['rallied/reviewed/verify', [renamed]]
        ])
        expect(Exit.isSuccess(run.result) ? run.result.value : undefined).toMatchObject({
          settled: true,
          unsettled: []
        })
      })
    ))

  it('makes no epic branch when delivery lands on the default branch', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, deliversTo: { target: 'default_branch', layer: 'run' } },
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(run.steps.map(step => step.name)).not.toContain('epic-branch')
      })
    ))

  it('marks new tests verify never ran as unverified for review and on the ChangeRequest, and does not approve it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, approvals, activities } = host()

        const skipping = verified('r1', [
          {
            ...check('test', 'passed'),
            newNotRun: ['docker.test.ts > waits for the container'],
            skippedSinceBaseline: ['socket.test.ts > decodes the socket path']
          }
        ])

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': skipping },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        const notRun = [
          'test skipped 1 new test on the tree tree-r1, so verify never ran them: docker.test.ts > waits for the container',
          'test skipped 1 test on the tree tree-r1 that ran on the baseline: socket.test.ts > decodes the socket path'
        ]

        expect(run.childLaunches[0]?.input).toMatchObject({ notRun })
        expect(Exit.isSuccess(run.result) ? run.result.value : undefined).toMatchObject({
          settled: false,
          unsettled: notRun
        })
        expect(approvals).toEqual([])
        expect(opened[0]?.body).toContain('**Not verified.**')
        expect(opened[0]?.body).toContain('- test: `docker.test.ts > waits for the container` is new and was skipped')
        expect(opened[0]?.body).toContain(
          '- test: `socket.test.ts > decodes the socket path` was skipped, and ran on the base branch'
        )
        expect(opened[0]?.body).not.toContain(notRun[0] ?? '')
        expect(opened[0]?.body).toContain('Only the tests verify never ran, listed under Evidence.')
      })
    ))

  it('reports a head-only failure that passed on recheck as flaky with test names and settles without ending partial', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, approvals, activities } = host()

        const flakyCheck = verified('r1', [
          {
            ...check('platform-quality', 'passed'),
            environmentFailure: {
              exitCode: 1,
              failedTests: ['src/program-run.store.contract.test.ts > takes a due default'],
              retryFailedTests: ['src/release-records.contract.test.ts > records a release']
            }
          }
        ])

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': flakyCheck },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(Exit.isSuccess(run.result) ? run.result.value : undefined).toMatchObject({
          settled: true,
          unsettled: []
        })
        expect(approvals).toHaveLength(1)
        expect(opened[0]?.body).toContain('passed (flaky, passed on recheck)')
        expect(opened[0]?.body).toContain('**Flaky.**')
        expect(opened[0]?.body).toContain(
          '- platform-quality: `src/program-run.store.contract.test.ts > takes a due default`'
        )
        expect(opened[0]?.body).toContain(
          '- platform-quality: `src/release-records.contract.test.ts > records a release` (failed only on recheck)'
        )
      })
    ))

  it('can approve as a Child Run, because every shipped Loop that calls it is granted what it needs', () => {
    const callers = Object.values(loops).filter(loop => loop.calls?.().includes(build))

    expect(callers.map(loop => loop.id).sort()).toEqual([
      'build',
      'compare-setups',
      'errand',
      'firewatch',
      'hindsight',
      'plan',
      'review'
    ])

    for (const loop of callers) expect(capabilitiesOf(loop), loop.id).toContain('approve_change_request')
  })

  it('declares no When Clause', () => {
    expect(build.when).toBeUndefined()
  })

  it('ends as nothing to do, with no review and no ChangeRequest, when the implementer leaves the head at the base (KIT-536)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, written, activities } = host()

        const criteria = [
          { criterion: 'Sessions cache per locale', status: 'met' as const, detail: 'Already on master' }
        ]

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, taskId: 'task-1' },
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, summary: 'The work is already on master', criteria }
          },
          verifications: { 'rallied/reviewed/verify': passing(targetHead) },
          activities
        })

        expect(run.result).toEqual(
          Exit.succeed({
            status: 'nothing_to_do',
            summary: 'The work is already on master',
            claims: ['Tests pass'],
            criteria,
            revision: targetHead,
            tree: `tree-${targetHead}`
          })
        )
        expect(run.childLaunches).toEqual([])
        expect(opened).toEqual([])
        expect(written).toEqual([{ milestone: 'started' }])
      })
    ))

  it('ends as nothing to do, reverted, with no second review and no ChangeRequest, when a fix returns the head to the base', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
          verifications: {
            'rallied/reviewed/verify': passing('r1'),
            'rallied/reviewed#2/verify': passing(targetHead)
          },
          children: {
            'rallied/reviewed/review': review([merged('blocker', 'src/cache.ts', 40, 'The change is not wanted')])
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
          status: 'nothing_to_do',
          summary: implemented.summary,
          revision: targetHead,
          reverted: true
        })
        expect(run.childLaunches.map(child => child.step)).toEqual(['rallied/reviewed/review'])
        expect(opened).toEqual([])
      })
    ))

  it('writes failed back when the Build fails, after it wrote started', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, written, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': scriptedFailure('The agent gave up') },
          activities
        })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(opened).toEqual([])
        expect(written).toEqual([{ milestone: 'started' }, { milestone: 'failed' }])
      })
    ))

  it('fixes what the review found, reviews again, and opens the ChangeRequest on the revision last reviewed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, approvals, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
          verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
          children: {
            'rallied/reviewed/review': review([merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')]),
            'rallied/reviewed#2/review': review([])
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
          revision: 'r2',
          rounds: 2,
          settled: true
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'write-back:started',
          'criteria:start',
          'surfaces',
          'implemented/implement',
          'implemented/declared',
          'rallied/reviewed/sync',
          'rallied/reviewed/verify',
          'rallied/reviewed/review',
          'rallied/fixed/fix',
          'rallied/reviewed#2/sync',
          'rallied/reviewed#2/verify',
          'rallied/reviewed#2/review',
          'opened/change-request',
          'opened/write-back',
          'opened/approve'
        ])
        expect(run.verifyLaunches.map(launch => [launch.step, launch.changedSince])).toEqual([
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', upToDate.base],
          ['rallied/reviewed#2/verify', upToDate.base]
        ])
        // Its last Review passed on the head that ships, so that Review approves it, not the Build that wrote it.
        expect(approvals).toEqual([{ changeRequestId: 'cr-1', head: 'r2', review: 'rallied/reviewed#2/review' }])
        expect(opened[0]?.body).toContain('revision `r2`')
        expect(opened[0]?.body).toContain('- Lint passes')
        // The second round follows the first's findings up by id, and reviews the fix since the head the first read.
        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).not.toHaveProperty(
          'earlier'
        )
        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed#2/review')?.input).toMatchObject({
          earlier: [{ id: 'src/cache.ts:40' }],
          reviewed: 'r1'
        })
      })
    ))

  it("reviews its first round as a fix of an earlier review's findings when given them", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()
        const earlier = [merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')]

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, reviewed: 'r0', earlier, scope: { met: false, unmet: ['Users can pick a locale'] } },
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
          reviewed: 'r0',
          earlier: [{ id: 'src/cache.ts:40' }],
          scope: { unmet: ['Users can pick a locale'] }
        })
      })
    ))

  it('says why its Review could not approve the ChangeRequest, refused or failed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const approvalOf = (approve: () => Effect.Effect<typeof ApproveChangeRequestResult.Type, StepFailed>) =>
          Effect.gen(function* () {
            const { activities } = host()

            const run = yield* testLoop(build, {
              context: buildContext,
              input: words,
              outputs: { ...synced, 'implemented/implement': implemented },
              verifications: { 'rallied/reviewed/verify': passing('r1') },
              children: { 'rallied/reviewed/review': review([]) },
              activities: { ...activities, mergeChangeRequest: { approve } }
            })

            return Exit.isSuccess(run.result) ? changed(run.result.value).approval : undefined
          })

        const refused = { approved: false, reason: 'A Run cannot approve its own work' } as const

        expect(yield* approvalOf(() => Effect.succeed(refused))).toEqual(refused)
        expect(
          yield* approvalOf(() =>
            Effect.fail(new StepFailed({ step: 'opened/approve', reason: 'capability_denied: approve_change_request' }))
          )
        ).toEqual({ approved: false, reason: 'capability_denied: approve_change_request' })
      })
    ))

  it('writes a dispute that stands into the ChangeRequest, which still opens, unapproved', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, approvals, activities } = host()
        const blocker = merged('blocker', 'src/api.ts', 12, 'Unchecked input')

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: {
            ...synced,
            'implemented/implement': implemented,
            'rallied/fixed/fix': fixed([{ findingId: 'src/api.ts:12', reason: 'The handler is generated' }])
          },
          verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
          children: {
            'rallied/reviewed/review': review([blocker]),
            'rallied/reviewed#2/review': review([blocker], [{ findingId: 'src/api.ts:12', accepted: false }])
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
          stopped: 'dispute_stands',
          settled: false,
          unsettled: ['Dispute stands on src/api.ts:12: Unchecked input (rebutted: The handler is generated)']
        })
        expect(opened).toHaveLength(1)
        expect(opened[0]?.body).toContain('- Dispute stands on src/api.ts:12: Unchecked input')
        expect(approvals).toEqual([])
      })
    ))

  it('stops at the round cap with the blockers left unsettled, and changes no code after the last review', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const blockers = (line: number) => review([merged('blocker', 'src/cache.ts', line, `Broken at ${line}`)])

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, maxRounds: 2 },
          outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
          verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
          children: { 'rallied/reviewed/review': blockers(40), 'rallied/reviewed#2/review': blockers(41) }
        })

        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
          stopped: 'round_cap',
          rounds: 2,
          revision: 'r2',
          unsettled: ['Unresolved blocker at src/cache.ts:41: Broken at 41']
        })

        const names = run.steps.map(step => step.name)

        expect(names.indexOf('rallied/reviewed#2/review')).toBeGreaterThan(names.lastIndexOf('rallied/fixed/fix'))
        expect(names).not.toContain('rallied/fixed#2/fix')
      })
    ))

  it('writes a failing gate as unsettled while the ChangeRequest still opens', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, maxRounds: 1 },
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': verified('r1', [check('test', 'failed')]) },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
          settled: false,
          stopped: 'round_cap',
          unsettled: ['test fails on the head tree tree-r1']
        })
        expect(opened[0]?.body).toContain('| test | `bun run test` | failed |')
        expect(opened[0]?.body).toContain('- test fails on the head tree tree-r1')
      })
    ))

  describe('a check that fails on the head', () => {
    const broken = (revision: string) =>
      verified(revision, [
        { ...check('test', 'failed'), outputTail: 'expected 2, got 3\n', failedTests: ['sum.test.ts > adds'] }
      ])

    const preExisting = (revision: string) => verified(revision, [{ ...check('lint', 'failed'), preExisting: true }])

    it('reaches the implementer with its output, and settles once it passes', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { opened, activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
            verifications: {
              'rallied/reviewed/verify': broken('r1'),
              'rallied/reviewed#2/verify': passing('r2')
            },
            children: { 'rallied/reviewed/review': review([]), 'rallied/reviewed#2/review': review([]) },
            activities
          })

          const prompt = run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt

          expect(prompt).toContain('`check: test`')
          expect(prompt).toContain('expected 2, got 3')
          expect(prompt).toContain('Failing tests:\n- sum.test.ts > adds')
          expect(prompt).toContain('with the Kitman tool check_output')
          expect(prompt).not.toContain('The review found these.')
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            revision: 'r2',
            rounds: 2,
            settled: true,
            stopped: 'settled'
          })
          expect(opened[0]?.body).toContain('Nothing is unsettled.')
        })
      ))

    it('tells the review which checks fail, and leaves them out of what it follows up, but reviews their fix as a fix', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
            verifications: {
              'rallied/reviewed/verify': broken('r1'),
              'rallied/reviewed#2/verify': passing('r2')
            },
            children: { 'rallied/reviewed/review': review([]), 'rallied/reviewed#2/review': review([]) },
            activities
          })

          const [first, second] = run.childLaunches.map(launch => launch.input)

          expect(first).toMatchObject({ failing: ['test'] })
          expect(second).toBeDefined()
          expect(second).not.toHaveProperty('failing')
          expect(second).not.toHaveProperty('earlier')
          expect(second).toMatchObject({ reviewed: 'r1' })
        })
      ))

    it('stops findings_returned, not settled, when the fix round leaves it failing', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { opened, activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
            verifications: {
              'rallied/reviewed/verify': broken('r1'),
              'rallied/reviewed#2/verify': broken('r2')
            },
            children: { 'rallied/reviewed/review': review([]), 'rallied/reviewed#2/review': review([]) },
            activities
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            rounds: 2,
            settled: false,
            stopped: 'findings_returned',
            unsettled: ['test fails on the head tree tree-r2: `sum.test.ts > adds`']
          })
          expect(opened[0]?.body).not.toContain('expected 2, got 3')
          expect(opened[0]?.body).toContain('- test fails on the head tree tree-r2: `sum.test.ts > adds`')
        })
      ))

    it('keeps going through a round that only changes what else is open, and stops at the round cap', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: {
              ...synced,
              'implemented/implement': implemented,
              'rallied/fixed/fix': fixed(),
              'rallied/fixed#2/fix': fixed()
            },
            verifications: {
              'rallied/reviewed/verify': broken('r1'),
              'rallied/reviewed#2/verify': broken('r2'),
              'rallied/reviewed#3/verify': broken('r3')
            },
            children: {
              'rallied/reviewed/review': review([merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')]),
              'rallied/reviewed#2/review': review([]),
              'rallied/reviewed#3/review': review([merged('major', 'src/cache.ts', 50, 'The entry never expires')])
            },
            activities
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            rounds: 3,
            settled: false,
            stopped: 'round_cap'
          })
        })
      ))

    it('takes no reviewer verdict for it: a rebuttal becomes a claim and the check stays open', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { opened, activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: {
              ...synced,
              'implemented/implement': implemented,
              'rallied/fixed/fix': fixed([{ findingId: 'check: test', reason: 'It is flaky' }])
            },
            verifications: {
              'rallied/reviewed/verify': broken('r1'),
              'rallied/reviewed#2/verify': broken('r2')
            },
            children: {
              'rallied/reviewed/review': review([]),
              'rallied/reviewed#2/review': review([], [{ findingId: 'check: test', accepted: true }])
            },
            activities
          })

          expect(run.childLaunches).toHaveLength(2)
          expect(run.childLaunches[1]?.input).not.toHaveProperty('rebuttals')
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            settled: false,
            stopped: 'findings_returned'
          })
          expect(opened[0]?.body).toContain('- Rebutted check: test: It is flaky')
        })
      ))

    it('reports it as unsettled under an Outcome whose gate does not read it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: { ...words, outcome: 'migration', maxRounds: 1 },
            outputs: {
              ...synced,
              'implemented/implement': { ...implemented, rollback: { name: 'rollback', command: 'bun run rollback' } }
            },
            verifications: {
              'rallied/reviewed/verify': verified('r1', [check('rollback', 'passed'), check('test', 'failed')])
            },
            children: { 'rallied/reviewed/review': review([]) },
            activities
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            settled: false,
            unsettled: ['test fails on the head tree tree-r1']
          })
        })
      ))

    it('starts no fix round for a check that already fails on the base', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { opened, activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: { ...synced, 'implemented/implement': implemented },
            verifications: { 'rallied/reviewed/verify': preExisting('r1') },
            children: { 'rallied/reviewed/review': review([]) },
            activities
          })

          expect(run.steps.map(step => step.name)).not.toContain('rallied/fixed/fix')
          expect(run.childLaunches).toHaveLength(1)
          expect(run.childLaunches[0]?.input).not.toHaveProperty('failing')
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            rounds: 1,
            settled: true,
            stopped: 'settled'
          })
          expect(opened[0]?.body).toContain('| lint | `bun run lint` | failed (also fails where the branch began) |')
        })
      ))

    it('starts no fix round for a check failing on a head with the base branch tree, and says nothing false', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { opened, activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: { ...words, outcome: 'investigation' },
            outputs: {
              ...synced,
              'deliverable/read': { deliverable: 'repository_change', reason: 'It asks for a rule' },
              'implemented/implement': {
                ...implemented,
                conclusion: { text: 'The lint rule is new', sources: ['bun run lint'] }
              }
            },
            verifications: {
              'rallied/reviewed/verify': { ...verified('main', [check('lint', 'failed')]), unchanged: true }
            },
            children: { 'rallied/reviewed/review': review([]) },
            activities
          })

          expect(run.steps.map(step => step.name)).not.toContain('rallied/fixed/fix')
          expect(run.childLaunches[0]?.input).not.toHaveProperty('failing')
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ rounds: 1, stopped: 'settled' })
          expect(Exit.isSuccess(run.result) && run.result.value && changed(run.result.value).unsettled).not.toContain(
            'lint fails on the head tree tree-main'
          )
          expect(opened[0]?.body).toContain('| lint | `bun run lint` | failed (also fails where the branch began) |')
        })
      ))

    it('shows the implementer a check that first fails after a rebuttal, past the dispute', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()
          const finding = merged('blocker', 'a.ts', 1, 'bad')

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: {
              ...synced,
              'implemented/implement': implemented,
              'rallied/fixed/fix': fixed([{ findingId: 'a.ts:1', reason: 'wrong' }]),
              'rallied/fixed#2/fix': fixed([{ findingId: 'a.ts:1', reason: 'still wrong' }])
            },
            verifications: {
              'rallied/reviewed/verify': passing('r1'),
              'rallied/reviewed#2/verify': verified('r2', [{ ...check('test', 'failed'), outputTail: 'boom' }]),
              'rallied/reviewed#3/verify': passing('r3')
            },
            children: {
              'rallied/reviewed/review': review([finding]),
              'rallied/reviewed#2/review': review([finding], [{ findingId: 'a.ts:1', accepted: false }]),
              'rallied/reviewed#3/review': review([finding], [{ findingId: 'a.ts:1', accepted: false }])
            },
            activities
          })

          expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed#2/fix')?.prompt).toContain('boom')
          expect(run.childLaunches[2]?.input).toMatchObject({ earlier: [{ id: 'a.ts:1' }] })
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            rounds: 3,
            settled: false,
            stopped: 'dispute_stands'
          })
        })
      ))

    it('keeps a dispute the implementer does not rebut again, and shows them the rejected rebuttal', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()
          const finding = merged('blocker', 'a.ts', 1, 'bad')

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: {
              ...synced,
              'implemented/implement': implemented,
              'rallied/fixed/fix': fixed([{ findingId: 'a.ts:1', reason: 'the reviewer misread it' }]),
              'rallied/fixed#2/fix': fixed()
            },
            verifications: {
              'rallied/reviewed/verify': passing('r1'),
              'rallied/reviewed#2/verify': verified('r2', [{ ...check('test', 'failed'), outputTail: 'boom' }]),
              'rallied/reviewed#3/verify': passing('r3')
            },
            children: {
              'rallied/reviewed/review': review([finding]),
              'rallied/reviewed#2/review': review([finding], [{ findingId: 'a.ts:1', accepted: false }]),
              'rallied/reviewed#3/review': review([finding], [{ findingId: 'a.ts:1', accepted: false }])
            },
            activities
          })

          expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed#2/fix')?.prompt).toContain(
            'You rebutted: the reviewer misread it'
          )
          expect(run.childLaunches[2]?.input).toMatchObject({
            rebuttals: [{ findingId: 'a.ts:1', reason: 'the reviewer misread it' }]
          })
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            stopped: 'dispute_stands',
            unsettled: ['Dispute stands on a.ts:1: bad (rebutted: the reviewer misread it)']
          })
        })
      ))

    it('settles a dispute the implementer ended by fixing the finding', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()
          const finding = merged('blocker', 'a.ts', 1, 'bad')

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: {
              ...synced,
              'implemented/implement': implemented,
              'rallied/fixed/fix': fixed([{ findingId: 'a.ts:1', reason: 'wrong' }]),
              'rallied/fixed#2/fix': fixed()
            },
            verifications: {
              'rallied/reviewed/verify': passing('r1'),
              'rallied/reviewed#2/verify': verified('r2', [{ ...check('test', 'failed'), outputTail: 'boom' }]),
              'rallied/reviewed#3/verify': passing('r3')
            },
            children: {
              'rallied/reviewed/review': review([finding]),
              'rallied/reviewed#2/review': review([finding], [{ findingId: 'a.ts:1', accepted: false }]),
              'rallied/reviewed#3/review': review([])
            },
            activities
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            settled: true,
            stopped: 'settled',
            unsettled: []
          })
        })
      ))

    it('still stops on a dispute once the implementer has seen the failure', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()
          const finding = merged('blocker', 'a.ts', 1, 'bad')

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: {
              ...synced,
              'implemented/implement': implemented,
              'rallied/fixed/fix': fixed([{ findingId: 'a.ts:1', reason: 'wrong' }])
            },
            verifications: { 'rallied/reviewed/verify': broken('r1'), 'rallied/reviewed#2/verify': broken('r2') },
            children: {
              'rallied/reviewed/review': review([finding]),
              'rallied/reviewed#2/review': review([finding], [{ findingId: 'a.ts:1', accepted: false }])
            },
            activities
          })

          expect(run.steps.map(step => step.name)).not.toContain('rallied/fixed#2/fix')
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ rounds: 2, stopped: 'dispute_stands' })
        })
      ))

    it('gives a check that fails differently another fix round', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()

          const failingWith = (revision: string, outputTail: string) =>
            verified(revision, [{ ...check('test', 'failed'), outputTail }])

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: {
              ...synced,
              'implemented/implement': implemented,
              'rallied/fixed/fix': fixed(),
              'rallied/fixed#2/fix': fixed()
            },
            verifications: {
              'rallied/reviewed/verify': failingWith('r1', 'FAIL a.test.ts'),
              'rallied/reviewed#2/verify': failingWith('r2', 'FAIL b.test.ts'),
              'rallied/reviewed#3/verify': passing('r3')
            },
            children: {
              'rallied/reviewed/review': review([]),
              'rallied/reviewed#2/review': review([]),
              'rallied/reviewed#3/review': review([])
            },
            activities
          })

          expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed#2/fix')?.prompt).toContain(
            'FAIL b.test.ts'
          )
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            rounds: 3,
            settled: true,
            stopped: 'settled'
          })
        })
      ))

    it('stops at the round cap when each round fails differently', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: { ...words, maxRounds: 2 },
            outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
            verifications: {
              'rallied/reviewed/verify': verified('r1', [{ ...check('test', 'failed'), outputTail: 'took 1s' }]),
              'rallied/reviewed#2/verify': verified('r2', [{ ...check('test', 'failed'), outputTail: 'took 2s' }])
            },
            children: { 'rallied/reviewed/review': review([]), 'rallied/reviewed#2/review': review([]) },
            activities
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            rounds: 2,
            settled: false,
            stopped: 'round_cap'
          })
        })
      ))

    it('stops without another review when the fix only rebutted the check and left the tree as it was', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { opened, activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: {
              ...synced,
              'implemented/implement': implemented,
              'rallied/fixed/fix': fixed([{ findingId: 'check: test', reason: 'It is flaky' }])
            },
            verifications: { 'rallied/reviewed/verify': broken('r1'), 'rallied/reviewed#2/verify': broken('r1') },
            children: { 'rallied/reviewed/review': review([]) },
            activities
          })

          expect(run.childLaunches).toHaveLength(1)
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            rounds: 1,
            settled: false,
            stopped: 'findings_returned',
            unsettled: ['test fails on the head tree tree-r1: `sum.test.ts > adds`']
          })
          expect(opened[0]?.body).toContain('- Rebutted check: test: It is flaky')
        })
      ))
  })

  it('settles a bug only once its reproducing check fails before the fix and passes after it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const script = (reproduction: VerifyResult) => ({
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented
          },
          verifications: {
            'reproduced/verify': reproduction,
            'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        const reproduced = yield* testLoop(build, script(verified('r0', [check('regression', 'failed')])))
        const unreproduced = yield* testLoop(build, script(verified('r0', [check('regression', 'passed')])))

        expect(reproduced.steps.map(step => step.name).slice(0, 6)).toEqual([
          'write-back:started',
          'criteria:start',
          'surfaces',
          'reproduced/reproduce',
          'reproduced/verify',
          'implemented/implement'
        ])
        expect(Exit.isSuccess(reproduced.result) && changed(reproduced.result.value).settled).toBe(true)
        expect(Exit.isSuccess(unreproduced.result) && unreproduced.result.value).toMatchObject({
          settled: false,
          unsettled: ['regression does not fail on the base tree tree-r0, so the bug is not reproduced']
        })
      })
    ))

  it('runs the reproducing check on the base and on every head, so a bug that fails before and passes after settles', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/fixed/fix': { summary: 'Fixed it', claims: [], rebuttals: [] }
          },
          verifications: {
            'reproduced/verify': verified('r0', [
              check('test', 'failed'),
              { ...check('regression', 'failed'), outputTail: 'Expected the German session' }
            ]),
            'rallied/reviewed/verify': verified('r1', [check('test', 'passed'), check('regression', 'passed')]),
            'rallied/reviewed#2/verify': verified('r2', [check('test', 'passed'), check('regression', 'passed')])
          },
          children: {
            'rallied/reviewed/review': review([merged('major', 'src/cache.ts', 3, 'Off by one')]),
            'rallied/reviewed#2/review': review([])
          }
        })

        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [regression]],
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', [regression]],
          ['rallied/reviewed#2/verify', [regression]]
        ])
        expect(run.visits[0]).toMatchObject({ name: 'reproduced', outcome: 'Reproduced' })
        expect(JSON.stringify(run.visits[0])).not.toContain('Expected the German session')
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('has every clash of its documented checks renamed at once, with the checks the repository can run (KIT-444)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const suggested = { name: 'test', command: 'bun run test' }
        const docs = { name: 'docs', command: 'bun run docs' }
        const otherDocs = { name: 'docs', command: 'bun run docs:links' }
        const narrower = { name: 'test', command: 'bun --filter @kitman/npm-release test' }

        const refusal =
          'Already a check of this repository with another command: test. Two checks named with different commands: docs, test; give each check its own name. Its checks are test: `bun run test`'

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'docs' },
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, checks: [suggested], documented: [docs, otherDocs, narrower] },
            'implemented/rename': { renamed: { '3': 'docs-links', '4': 'npm-release' } }
          },
          verifications: { 'implemented/proofs': scriptedFailure(refusal, 'step_refused') },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        const renamed = [docs, { ...otherDocs, name: 'docs-links' }, { ...narrower, name: 'npm-release' }]

        expect(run.agentLaunches.filter(launch => launch.step === 'implemented/rename')).toHaveLength(1)
        expect(run.agentLaunches.find(launch => launch.step === 'implemented/rename')?.prompt).toContain(refusal)
        expect(run.verifyLaunches.map(launch => [launch.step, launch.checks, launch.suggested, launch.extra])).toEqual([
          ['implemented/proofs', [], [suggested], [docs, otherDocs, narrower]],
          ['implemented/proofs-renamed', [], [suggested], renamed],
          ['rallied/reviewed/verify', undefined, [suggested], renamed]
        ])
        expect(Exit.isSuccess(run.result) ? run.result.value : undefined).toMatchObject({
          settled: true,
          unsettled: []
        })
      })
    ))

  it('fails a docs Build whose renamed checks Kitman still refuses, before the review', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const refusal = scriptedFailure('Two checks named with different commands: docs', 'step_refused')

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'docs' },
          outputs: {
            ...synced,
            'implemented/implement': {
              ...implemented,
              documented: [
                { name: 'docs', command: 'bun run docs' },
                { name: 'docs', command: 'bun run docs:links' }
              ]
            },
            'implemented/rename': { renamed: {} }
          },
          verifications: { 'implemented/proofs': refusal, 'implemented/proofs-renamed': refusal },
          activities: host().activities
        })

        expect(run.verifyLaunches.map(launch => launch.step)).toEqual([
          'implemented/declared',
          'implemented/proofs',
          'implemented/proofs-renamed'
        ])
        expect(Exit.isFailure(run.result)).toBe(true)
      })
    ))

  it('refuses a documented command that does not start when named, with the checks the repository can run (KIT-444)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const example = { name: 'example', command: 'bunx kitman-example', workingDirectory: 'examples/new' }
        const fixed = { name: 'example', command: 'bun run example', workingDirectory: 'examples/new' }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'docs' },
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, documented: [example] },
            'implemented/rename': {
              renamed: {},
              commands: { '1': { command: fixed.command, workingDirectory: fixed.workingDirectory } }
            }
          },
          verifications: {
            'implemented/proofs': {
              ...verified('r0', [
                {
                  ...check('example', 'failed'),
                  command: example.command,
                  outputTail: 'kitman-example: not found',
                  notStarted: true,
                  suggested: true
                }
              ]),
              runnable: [{ name: 'test', command: 'bun run test' }]
            },
            'implemented/proofs-renamed': verified('r0', [
              { ...check('example', 'passed'), command: fixed.command, suggested: true }
            ]),
            'rallied/reviewed/verify': verified('r1', [
              check('test', 'passed'),
              { ...check('example', 'passed'), command: fixed.command, suggested: true }
            ])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        const prompt = run.agentLaunches.find(launch => launch.step === 'implemented/rename')?.prompt

        expect(prompt).toContain('Could not start: example: `bunx kitman-example` printed "kitman-example: not found"')
        expect(prompt).toContain('Its checks are test: `bun run test`')
        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['implemented/declared', undefined],
          ['implemented/proofs', [example]],
          ['implemented/proofs-renamed', [fixed]],
          ['rallied/reviewed/verify', [fixed]]
        ])
        expect(Exit.isSuccess(run.result) ? run.result.value : undefined).toMatchObject({
          settled: true,
          unsettled: []
        })
      })
    ))

  it('fails a docs Build whose corrected command still does not start, before the review (KIT-444)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const example = { name: 'example', command: 'bunx kitman-example' }

        const unstarted = verified('r0', [
          { ...check('example', 'failed'), command: example.command, notStarted: true, suggested: true }
        ])

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'docs' },
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, documented: [example] },
            'implemented/rename': { renamed: {} }
          },
          verifications: { 'implemented/proofs': unstarted, 'implemented/proofs-renamed': unstarted },
          activities: host().activities
        })

        expect(run.verifyLaunches.map(launch => launch.step)).toEqual([
          'implemented/declared',
          'implemented/proofs',
          'implemented/proofs-renamed'
        ])
        expect(Exit.isFailure(run.result)).toBe(true)
      })
    ))

  it('renames no check when Kitman refuses its verify for another reason than a name', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'docs' },
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, documented: [{ name: 'docs', command: 'bun run docs' }] }
          },
          verifications: {
            'implemented/proofs': scriptedFailure('The Run has no repository to verify', 'step_refused')
          },
          activities: host().activities
        })

        expect(run.agentLaunches.map(launch => launch.step)).not.toContain('implemented/rename')
        expect(Exit.isFailure(run.result)).toBe(true)
      })
    ))

  it("has a suggested check that takes the reproducing check's name renamed before the review (KIT-444)", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const suggested = { name: 'regression', command: 'bun run test' }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': { ...implemented, checks: [suggested] },
            'implemented/rename': { renamed: { '1': 'unit-tests' } }
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('unit-tests', 'passed'), check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'implemented/rename')?.prompt).toContain(
          'Two checks named with different commands: regression'
        )
        expect(run.verifyLaunches.map(launch => [launch.step, launch.suggested, launch.extra])).toEqual([
          ['reproduced/verify', undefined, [regression]],
          ['rallied/reviewed/verify', [{ ...suggested, name: 'unit-tests' }], [regression]]
        ])
      })
    ))

  it('has a reproducing check refused under an approved name renamed when named, keeping its command (KIT-444)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const narrower = { name: 'test', command: regression.command }

        const refusal =
          'Already a check of this repository with another command: test. Its checks are test: `bun run test`'

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: narrower, summary: 'Added a failing test' },
            'reproduced/rename': { renamed: { '1': 'regression' } },
            'implemented/implement': implemented
          },
          verifications: {
            'reproduced/verify': scriptedFailure(refusal, 'step_refused'),
            'reproduced/verify-renamed': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('test', 'passed'), check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'reproduced/rename')?.prompt).toContain(refusal)
        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [narrower]],
          ['reproduced/verify-renamed', [regression]],
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', [regression]]
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('does not count a reproducing check that did not start as failing before the fix, and has it corrected (KIT-444)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const missing = { name: 'regression', command: "vitst src/regression.test.ts -t 'totals keep their currency'" }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: missing, summary: 'Added a failing test' },
            'reproduced/rename': { renamed: {}, commands: { '1': { command: regression.command } } },
            'implemented/implement': implemented
          },
          verifications: {
            'reproduced/verify': {
              ...verified('r0', [
                check('test', 'failed'),
                { ...check('regression', 'failed'), command: missing.command, notStarted: true, suggested: true }
              ]),
              runnable: [{ name: 'test', command: 'bun run test' }]
            },
            'reproduced/verify-renamed': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('test', 'passed'), check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'reproduced/rename')?.prompt).toContain(
          `Could not start: regression: \`${missing.command}\``
        )
        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [missing]],
          ['reproduced/verify-renamed', [regression]],
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', [regression]]
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('has a reproducing check name the approved check whose services it needs, and runs it with them on every head (KIT-1613)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const onPostgres = { ...regression, partOf: 'test' }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'reproduced/rename': { renamed: {}, commands: { '1': { command: regression.command, partOf: 'test' } } },
            'implemented/implement': implemented
          },
          verifications: {
            'reproduced/verify': verified('r0', [
              check('test', 'failed'),
              { ...check('regression', 'passed'), command: regression.command, notStarted: true, suggested: true }
            ]),
            'reproduced/verify-renamed': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('test', 'passed'), check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        const promptOf = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt

        expect(promptOf('reproduced/reproduce')).toContain("set `partOf` in `check` to that check's name")
        expect(promptOf('reproduced/rename')).toContain('give the same command with `partOf`')
        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [regression]],
          ['reproduced/verify-renamed', [onPostgres]],
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', [onPostgres]]
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('refuses a renamed reproducing check that runs no single test before verify runs it (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const narrower = { name: 'test', command: regression.command }

        const refusal =
          'Already a check of this repository with another command: test. Its checks are test: `bun run test`'

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: narrower, summary: 'Added a failing test' },
            'reproduced/rename': { renamed: { '1': 'regression' }, commands: { '1': { command: 'bun run test' } } }
          },
          verifications: { 'reproduced/verify': scriptedFailure(refusal, 'step_refused') }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'reproduced/rename')?.prompt).toContain(
          'must still run only the test reproducing the bug'
        )
        expect(run.verifyLaunches.map(launch => launch.step)).toEqual(['reproduced/verify'])
        expect(Exit.isFailure(run.result) && Cause.squash(run.result.cause)).toMatchObject({
          step: 'reproduced',
          code: 'step_refused',
          reason: expect.stringContaining('does not name one test file and filter on one exact title')
        })
      })
    ))

  it('has the fixer re-bind a reproducing check whose test its fix renamed, where it writes the fix, and lands it (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        // The check's name is not its test's title, as in KIT-965's Build.
        const bound = {
          name: 'runner-update:queued-run-during-drain',
          command: "bun run test:vitest apps/cli/src/runner-update.test.ts -t 'drains the long Run first'"
        }

        const renamed = {
          ...bound,
          command:
            "bun run test:vitest apps/cli/src/runner-update.test.ts -t 'a Runner with a long Run and a queued Run updates without the queued Run waiting for the long one'"
        }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: bound, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/fixed/fix': { summary: 'Renamed the test to the criterion', claims: [], rebuttals: [] },
            'rallied/reviewed#2/relocate': { command: renamed.command, workingDirectory: '.' }
          },
          verifications: {
            'reproduced/verify': verified('r0', [
              check('test', 'failed'),
              { ...check(bound.name, 'failed'), ...bound }
            ]),
            'rallied/reviewed/verify': verified('r1', [
              check('test', 'passed'),
              { ...check(bound.name, 'passed'), ...bound }
            ]),
            'rallied/reviewed#2/verify': verified('r2', [
              check('test', 'passed'),
              { ...check(bound.name, 'passed'), ...bound, suggested: true, notStarted: true }
            ]),
            'rallied/reviewed#2/verify-rebound': verified('r2', [
              check('test', 'passed'),
              { ...check(bound.name, 'passed'), ...renamed }
            ])
          },
          children: {
            'rallied/reviewed/review': review([
              merged('major', 'apps/cli/src/runner-update.test.ts', 92, 'Name the test as the criterion')
            ]),
            'rallied/reviewed#2/review': review([])
          }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'rallied/reviewed#2/relocate')?.prompt).toContain(
          `The reproducing check ${bound.name} (\`${bound.command}\`) ran no test on the head tree tree-r2`
        )
        expect(run.verifyLaunches.map(launch => [launch.step, launch.checks, launch.extra])).toEqual([
          ['reproduced/verify', undefined, [bound]],
          ['implemented/declared', [], undefined],
          ['rallied/reviewed/verify', undefined, [bound]],
          ['rallied/reviewed#2/verify', undefined, [bound]],
          ['rallied/reviewed#2/verify-rebound', [], [renamed]]
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('fails the fix, saying why, when its reproducing test runs nowhere it is re-bound to, before any review (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/fixed/fix': fixed(),
            'rallied/reviewed#2/relocate': { command: regression.command, workingDirectory: '.' }
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('test', 'passed'), check('regression', 'passed')]),
            'rallied/reviewed#2/verify': verified('r2', [
              { ...check('regression', 'passed'), ...regression, notStarted: true }
            ]),
            'rallied/reviewed#2/verify-rebound': verified('r2', [
              { ...check('regression', 'passed'), ...regression, notStarted: true }
            ])
          },
          children: { 'rallied/reviewed/review': review([merged('major', 'src/cache.ts', 3, 'Off by one')]) }
        })

        expect(run.childLaunches.map(launch => launch.step)).not.toContain('rallied/reviewed#2/review')
        expect(Exit.isFailure(run.result) && Cause.squash(run.result.cause)).toMatchObject({
          step: 'reviewed',
          code: 'step_refused',
          reason: expect.stringContaining('the test moved or is gone')
        })
      })
    ))

  it('runs the reproducing check as the fixer re-bound it to the test it renamed, on every head after (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const bound = { name: 'cache:locale-key', command: "bun run test:vitest src/cache.test.ts -t 'old title'" }
        const renamed = { ...bound, command: "bun run test:vitest src/cache.test.ts -t 'new title'" }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: bound, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/fixed/fix': { ...fixed(), reproducing: { command: renamed.command, workingDirectory: '.' } }
          },
          verifications: {
            'reproduced/verify': verified('r0', [
              check('test', 'failed'),
              { ...check(bound.name, 'failed'), ...bound }
            ]),
            'rallied/reviewed/verify': verified('r1', [
              check('test', 'passed'),
              { ...check(bound.name, 'passed'), ...bound }
            ]),
            'rallied/reviewed#2/verify': verified('r2', [
              check('test', 'passed'),
              { ...check(bound.name, 'passed'), ...renamed }
            ])
          },
          children: {
            'rallied/reviewed/review': review([
              merged('major', 'src/cache.test.ts', 92, 'Name the test as the criterion')
            ]),
            'rallied/reviewed#2/review': review([])
          }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt).toContain(
          'If you rename or move that test'
        )
        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [bound]],
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', [bound]],
          ['rallied/fixed/reproducing', [renamed]],
          ['rallied/reviewed#2/verify', [renamed]]
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('has the fixer re-bind a reproducing check that runs no test on the head to its one test, and runs only that (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const bound = { name: 'cache:locale-key', command: "bun run test:vitest src/cache.test.ts -t 'old title'" }
        const moved = { ...bound, command: "bun run test:vitest src/locale-cache.test.ts -t 'old title'" }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: bound, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/reviewed/relocate': { command: moved.command, workingDirectory: '.' }
          },
          verifications: {
            'reproduced/verify': verified('r0', [
              check('test', 'failed'),
              { ...check(bound.name, 'failed'), ...bound }
            ]),
            'rallied/reviewed/verify': verified('r1', [
              check('test', 'passed'),
              { ...check(bound.name, 'passed'), ...bound, suggested: true, notStarted: true }
            ])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'rallied/reviewed/relocate')?.prompt).toContain(
          'ran no test on the head tree tree-r1'
        )
        expect(run.verifyLaunches.map(launch => [launch.step, launch.revision, launch.checks, launch.extra])).toEqual([
          ['reproduced/verify', undefined, undefined, [bound]],
          ['implemented/declared', undefined, [], undefined],
          ['rallied/reviewed/verify', undefined, undefined, [bound]],
          ['rallied/reviewed/verify-rebound', 'r1', [], [moved]]
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('never runs a reproducing check that ran no test on the head on its whole file, so other tests there cannot land it (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const bound = { name: 'cache:locale-key', command: "bun run test:vitest src/cache.test.ts -t 'old title'" }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: bound, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/reviewed/relocate': { command: 'bun run test:vitest src/cache.test.ts', workingDirectory: '.' }
          },
          verifications: {
            'reproduced/verify': verified('r0', [
              check('test', 'failed'),
              { ...check(bound.name, 'failed'), ...bound }
            ]),
            'rallied/reviewed/verify': verified('r1', [
              check('test', 'passed'),
              { ...check(bound.name, 'passed'), ...bound, suggested: true, notStarted: true }
            ])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.verifyLaunches.map(launch => launch.step)).not.toContain('rallied/reviewed/verify-rebound')
        expect(run.childLaunches.map(launch => launch.step)).not.toContain('rallied/reviewed/review')
        expect(Exit.isFailure(run.result) && Cause.squash(run.result.cause)).toMatchObject({
          step: 'reviewed',
          code: 'step_refused',
          reason: expect.stringContaining('does not name one test file and filter on one exact title')
        })
      })
    ))

  it('fails, saying why, when the reproducing test runs on the head neither as bound nor as re-bound, not at the land gate (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const bound = { name: 'cache:locale-key', command: "bun run test:vitest src/cache.test.ts -t 'old title'" }
        const moved = { ...bound, command: "bun run test:vitest src/locale-cache.test.ts -t 'old title'" }

        const ranNone = (revision: string, command: string) =>
          verified(revision, [
            check('test', 'passed'),
            { ...check(bound.name, 'passed'), name: bound.name, command, suggested: true, notStarted: true }
          ])

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: bound, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/reviewed/relocate': { command: moved.command, workingDirectory: '.' }
          },
          verifications: {
            'reproduced/verify': verified('r0', [
              check('test', 'failed'),
              { ...check(bound.name, 'failed'), ...bound }
            ]),
            'rallied/reviewed/verify': ranNone('r1', bound.command),
            'rallied/reviewed/verify-rebound': ranNone('r1', moved.command)
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.childLaunches.map(launch => launch.step)).not.toContain('rallied/reviewed/review')
        expect(Exit.isFailure(run.result) && Cause.squash(run.result.cause)).toMatchObject({
          reason: expect.stringContaining('the test moved or is gone')
        })
      })
    ))

  it('has a reproducing check that runs no single test bound to one where it is written (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const suite = { name: 'regression', command: 'bun run test' }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: suite, summary: 'Added a failing test' },
            'reproduced/bind': { command: regression.command, workingDirectory: '.' },
            'implemented/implement': implemented
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('test', 'passed'), check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'reproduced/bind')?.prompt).toContain(
          'does not name one test file and filter on one exact title'
        )
        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [regression]],
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', [regression]]
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it("binds a package's reproducing check to a command run from the repository's root when it gives that root (KIT-970)", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const suite = { name: 'regression', command: 'bun run test', workingDirectory: 'apps/cli' }
        const root = { name: 'regression', command: "bun run test:vitest apps/cli/src/regression.test.ts -t 'totals'" }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: suite, summary: 'Added a failing test' },
            'reproduced/bind': { command: root.command, workingDirectory: '.' },
            'implemented/implement': implemented
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'reproduced/bind')?.prompt).toContain(
          '`.` for the root itself'
        )
        expect(run.verifyLaunches.slice(0, 2).map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [root]],
          ['implemented/declared', undefined]
        ])
      })
    ))

  it('fails where the reproducing check is written, saying why, when it still runs no single test (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: { name: 'regression', command: 'bun run test' }, summary: 'Added it' },
            'reproduced/bind': { command: 'bun run test:vitest src/regression.test.ts', workingDirectory: '.' }
          }
        })

        expect(run.verifyLaunches).toEqual([])
        expect(Exit.isFailure(run.result) && Cause.squash(run.result.cause)).toMatchObject({
          code: 'step_refused',
          reason: expect.stringContaining('does not name one test file and filter on one exact title')
        })
      })
    ))

  it('runs the reproducing check as the implementer re-bound it to the test it renamed (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const renamed = { ...regression, command: "bun run test:vitest src/regression.test.ts -t 'renamed'" }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': {
              ...implemented,
              reproducing: { command: renamed.command, workingDirectory: '.' }
            }
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('test', 'passed'), check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'implemented/implement')?.prompt).toContain(
          `The bug's reproducing check regression (\`${regression.command}\`) runs only its test`
        )
        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [regression]],
          ['implemented/reproducing', [renamed]],
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', [renamed]]
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('has the implementer re-bind a reproducing test that no longer runs where the check names it, as on a continued branch (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const moved = {
          ...regression,
          command: "bun run test:vitest src/totals.test.ts -t 'totals keep their currency'"
        }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/reviewed/relocate': { command: moved.command, workingDirectory: '.' }
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [
              { ...check('regression', 'passed'), ...regression, notStarted: true }
            ]),
            'rallied/reviewed/verify-rebound': verified('r1', [check('test', 'passed'), check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'rallied/reviewed/relocate')?.prompt).toContain(
          'ran no test on the head tree tree-r1'
        )
        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [regression]],
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', [regression]],
          ['rallied/reviewed/verify-rebound', [moved]]
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('fails the implementation, saying why, when its reproducing test is gone, before the rally (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ranNone = verified('r1', [{ ...check('regression', 'passed'), ...regression, notStarted: true }])

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/reviewed/relocate': { command: regression.command, workingDirectory: '.' }
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': ranNone,
            'rallied/reviewed/verify-rebound': ranNone
          }
        })

        expect(run.childLaunches.map(launch => launch.step)).not.toContain('rallied/reviewed/review')
        expect(Exit.isFailure(run.result) && Cause.squash(run.result.cause)).toMatchObject({
          step: 'reviewed',
          code: 'step_refused',
          reason: expect.stringContaining('ran no test on the head tree tree-r1, nor did it re-bound')
        })
      })
    ))

  it('reports a reproducing check whose test runner is missing as a setup problem and does not queue it again, KIT-1238', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const missingRunner = verified('r1', [
          {
            ...check('regression', 'failed'),
            ...regression,
            outputTail: 'bash: line 1: vitest: command not found',
            suggested: true,
            notStarted: true,
            couldNotStart: true
          }
        ])

        const questions: { readonly step: string; readonly prompt: string; readonly humanOnly?: boolean }[] = []

        const waiting = yield* stillWaiting(
          testLoop(build, {
            context: buildContext,
            input: { ...words, outcome: 'bug' },
            outputs: {
              ...synced,
              'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
              'implemented/implement': implemented,
              'rallied/reviewed/relocate': { command: regression.command, workingDirectory: '.' }
            },
            verifications: {
              'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
              'rallied/reviewed/verify': missingRunner,
              'rallied/reviewed/verify-rebound': missingRunner
            }
          })
        )

        expect(waiting).toBe(true)

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/reviewed/relocate': { command: regression.command, workingDirectory: '.' }
          },
          answers: { 'rallied/reviewed/setUp/ask': 'stop' },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': missingRunner,
            'rallied/reviewed/verify-rebound': missingRunner
          }
        })

        questions.push(...run.questions)
        const failure = Exit.isFailure(run.result) ? String(Cause.squash(run.result.cause)) : ''
        const told = [failure, ...questions.map(question => question.prompt)].join('\n')

        expect(told).not.toContain('the test moved or is gone')
        expect(told).toContain('vitest: command not found')
        expect(told).toContain('kitman.config.ts')
        expect(run.agentLaunches.map(launch => launch.step)).not.toContain('rallied/reviewed/relocate')
        expect(run.verifyLaunches.map(launch => launch.step)).toEqual([
          'reproduced/verify',
          'implemented/declared',
          'rallied/reviewed/verify'
        ])
      })
    ))

  it('runs a reproducing check again once its checkout is set up, keeping the implementation, KIT-1238', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented
          },
          answers: { 'rallied/reviewed/setUp/ask': 'run_again' },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [
              {
                ...check('regression', 'failed'),
                ...regression,
                outputTail: 'bash: line 1: vitest: command not found',
                suggested: true,
                notStarted: true,
                couldNotStart: true
              }
            ]),
            'rallied/reviewed/setUp/verify': verified('r1', [{ ...check('regression', 'passed'), ...regression }])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.questions.map(question => question.prompt).join('\n')).toContain('kitman.config.ts')
        expect(run.agentLaunches.filter(launch => launch.step === 'implemented/implement')).toHaveLength(1)
        expect(run.agentLaunches.map(launch => launch.step)).not.toContain('rallied/reviewed/relocate')
        expect(run.verifyLaunches.map(launch => launch.step)).toContain('rallied/reviewed/setUp/verify')
        expect(run.verifyLaunches.map(launch => launch.step)).not.toContain('rallied/reviewed/verify-rebound')
      })
    ))

  it('asks again, keeping the implementation, when the new setup itself fails, KIT-1238', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const setupFailed = "`make setup` failed, so nothing could run in the checkout: No rule to make target 'setup'"

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented
          },
          answers: { 'rallied/reviewed/setUp/ask': 'run_again', 'rallied/reviewed/setUp#2/ask': 'run_again' },
          verifications: {
            'reproduced/verify': verified('r0', [check('regression', 'failed')]),
            'rallied/reviewed/verify': lackingRunner(regression.command),
            'rallied/reviewed/setUp/verify': scriptedFailure(setupFailed),
            'rallied/reviewed/setUp#2/verify': verified('r1', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.questions.map(question => question.step)).toEqual([
          'rallied/reviewed/setUp/ask',
          'rallied/reviewed/setUp#2/ask'
        ])
        expect(run.questions[1]?.prompt).toContain(setupFailed)
        expect(run.agentLaunches.filter(launch => launch.step === 'implemented/implement')).toHaveLength(1)
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true })
      })
    ))

  it('waits for a person when nobody attends a Run whose checkout lacks the test runner, KIT-1238', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const waiting = yield* stillWaiting(
          testLoop(build, {
            context: buildContext,
            input: { ...words, outcome: 'bug' },
            outputs: {
              ...synced,
              'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
              'implemented/implement': implemented
            },
            verifications: {
              'reproduced/verify': verified('r0', [check('regression', 'failed')]),
              'rallied/reviewed/verify': lackingRunner(regression.command)
            }
          })
        )

        expect(waiting).toBe(true)

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented
          },
          answers: { 'rallied/reviewed/setUp/ask': 'stop' },
          verifications: {
            'reproduced/verify': verified('r0', [check('regression', 'failed')]),
            'rallied/reviewed/verify': lackingRunner(regression.command)
          }
        })

        expect(run.questions.map(question => question.step)).toEqual(['rallied/reviewed/setUp/ask'])
        expect(run.questions[0]?.decision?.unanswered).toEqual({ waits: true })
        expect(run.questions[0]).toMatchObject({ humanOnly: true })
        expect(run.answers).toEqual([{ step: 'rallied/reviewed/setUp/ask', value: 'stop' }])
      })
    ))

  it('asks for a setup, not another command, when the reproducing check lacks its runner before the fix, KIT-1238', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'reproduced/rename': { renamed: {} },
            'implemented/implement': implemented
          },
          answers: { 'reproduced/setUp/ask': 'run_again' },
          verifications: {
            'reproduced/verify': lackingRunner(regression.command),
            'reproduced/setUp/verify': verified('r0', [check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.questions[0]?.prompt).toContain('kitman.config.ts')
        expect(run.verifyLaunches.map(launch => launch.step)).toEqual([
          'reproduced/verify',
          'reproduced/setUp/verify',
          'implemented/declared',
          'rallied/reviewed/verify'
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true })
      })
    ))

  it('has a mistyped runner of the reproducing check corrected, asking no person, KIT-1238', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const mistyped = { ...regression, command: "vitst src/regression.test.ts -t 'totals keep their currency'" }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: mistyped, summary: 'Added a failing test' },
            'reproduced/rename': { renamed: {}, commands: { '1': { command: regression.command } } },
            'implemented/implement': implemented
          },
          verifications: {
            'reproduced/verify': lackingRunner(mistyped.command),
            'reproduced/verify-renamed': verified('r0', [check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.questions).toEqual([])
        expect(run.verifyLaunches.map(launch => launch.step).slice(0, 2)).toEqual([
          'reproduced/verify',
          'reproduced/verify-renamed'
        ])
      })
    ))

  it('runs the reproducing check as re-bound by the implementer meeting its criteria (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const renamed = { ...regression, command: "bun run test:vitest src/regression.test.ts -t 'renamed'" }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1', outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'implemented/criteria': {
              criteria: [
                { criterion: 'Sessions are cached per locale', status: 'met', detail: 'src/regression.test.ts' }
              ],
              reproducing: { command: renamed.command, workingDirectory: '.' }
            }
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('test', 'passed'), check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) }
        })

        expect(run.agentLaunches.find(launch => launch.step === 'implemented/criteria')?.prompt).toContain(
          'If you rename or move that test'
        )
        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [regression]],
          ['implemented/reproducing', [renamed]],
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', [renamed]]
        ])
      })
    ))

  it('runs a reproducing check the fixer re-binds in the directory it gives, and asks again for one that runs no single test (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const bound = { ...regression, workingDirectory: 'apps/cli' }
        const renamed = { ...bound, command: "bun run test:vitest src/regression.test.ts -t 'renamed'" }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: bound, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/fixed/fix': { ...fixed(), reproducing: { command: 'bun run test', workingDirectory: 'apps/cli' } },
            'rallied/fixed/rebind': { command: renamed.command, workingDirectory: 'apps/cli' }
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('test', 'passed'), check('regression', 'passed')]),
            'rallied/reviewed#2/verify': verified('r2', [check('test', 'passed'), check('regression', 'passed')])
          },
          children: {
            'rallied/reviewed/review': review([
              merged('major', 'src/regression.test.ts', 9, 'Name it as the criterion')
            ]),
            'rallied/reviewed#2/review': review([])
          }
        })

        expect(run.verifyLaunches.map(launch => [launch.step, launch.extra])).toEqual([
          ['reproduced/verify', [bound]],
          ['implemented/declared', undefined],
          ['rallied/reviewed/verify', [bound]],
          ['rallied/fixed/reproducing', [renamed]],
          ['rallied/reviewed#2/verify', [renamed]]
        ])
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('ends as nothing to do when a fix returns a bug branch to the base, where its reproducing test is not (KIT-970)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'bug' },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'Added a failing test' },
            'implemented/implement': implemented,
            'rallied/fixed/fix': fixed()
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('test', 'failed'), check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('test', 'passed'), check('regression', 'passed')]),
            'rallied/fixed/reproducing': {
              ...verified(targetHead, [
                { ...check('regression', 'passed'), ...regression, suggested: true, notStarted: true }
              ]),
              unchanged: true
            },
            'rallied/reviewed#2/verify': verified(targetHead, [
              check('test', 'passed'),
              { ...check('regression', 'passed'), ...regression, suggested: true, notStarted: true }
            ])
          },
          children: {
            'rallied/reviewed/review': review([merged('blocker', 'src/cache.ts', 40, 'The change is not wanted')])
          }
        })

        expect(run.verifyLaunches.map(launch => launch.step)).not.toContain('rallied/reviewed#2/verify-rebound')
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
          status: 'nothing_to_do',
          revision: targetHead,
          reverted: true
        })
      })
    ))

  it('takes no check whose command or directory Kitman would refuse to run (KIT-444)', () => {
    const accepts = Schema.is(SuggestedCheck)

    expect(accepts({ name: 'docs', command: 'bun run docs', workingDirectory: 'docs' })).toBe(true)
    expect(accepts({ name: 'docs', command: '' })).toBe(false)
    expect(accepts({ name: 'docs', command: 'x'.repeat(2001) })).toBe(false)
    expect(accepts({ name: 'docs', command: 'bun run docs', workingDirectory: '' })).toBe(false)
    expect(accepts({ name: 'docs', command: 'bun run docs', workingDirectory: 'd'.repeat(501) })).toBe(false)
  })

  it('opens its ChangeRequest once, even when the Run is resumed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const script = {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        }

        const first = yield* testLoop(build, script)
        const resumed = yield* testLoop(build, { ...script, journal: first.journal })

        expect(resumed.result).toEqual(first.result)
        expect(resumed.activities).toEqual([])
        expect(opened).toHaveLength(1)
      })
    ))

  it('needs words or a Task to build', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, { context: buildContext, input: { outcome: 'feature' } })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(run.agentLaunches).toEqual([])
      })
    ))

  it('offers Conductor, another review, Tidy and a steered retry once it has settled', () => {
    expect(build.offers?.map(offer => offer.loop)).toEqual(['conductor', 'review', 'tidy', 'build'])
    expect(build.offers?.filter(offer => offer.from === 'next').map(offer => offer.loop)).toEqual([
      'conductor',
      'review'
    ])
  })

  it('stops a rally whose round repeats the last blockers, opens the ChangeRequest with them, and offers a retry', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()
        const blocker = merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, maxRounds: 5 },
          outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
          verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
          children: { 'rallied/reviewed/review': review([blocker]), 'rallied/reviewed#2/review': review([blocker]) },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
          stopped: 'findings_returned',
          settled: false,
          rounds: 2
        })
        expect(opened[0]?.body).toContain('Unresolved blocker at src/cache.ts:40')
        expect(build.offers).toContainEqual(expect.objectContaining({ id: 'retry', loop: 'build' }))
      })
    ))

  it('sends nothing back for a Task with no acceptance criteria, which the implementer answers with none', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1' },
          outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [] } },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        expect(run.steps.map(step => step.name)).not.toContain('implemented/criteria')
      })
    ))

  it('sends unanswered criteria back to the implementer once before any review, and gives reviewers the answers', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const answers = {
          criteria: [
            { criterion: 'Sessions are cached per locale', status: 'met', detail: 'src/cache.test.ts' },
            { criterion: 'Hit rate is visible', status: 'after_merge', detail: 'needs production traffic' }
          ]
        }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1' },
          outputs: { ...synced, 'implemented/implement': implemented, 'implemented/criteria': answers },
          answers: { 'standing/unsettled': 'taken_over' },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(run.steps.map(step => step.name).slice(0, 7)).toEqual([
          'blockersAwaited/baseLooked/read',
          'write-back:started',
          'criteria:start',
          'surfaces',
          'implemented/implement',
          'implemented/criteria',
          'implemented/declared'
        ])
        expect(run.agentLaunches.find(launch => launch.step === 'implemented/criteria')?.prompt).toContain(
          'You did not answer the Task'
        )
        expect(run.childLaunches[0]?.input).toMatchObject({
          claims: expect.arrayContaining(['Criterion Sessions are cached per locale: met, src/cache.test.ts'])
        })
        expect(opened[0]?.body).toContain('## Acceptance criteria')
        expect(opened[0]?.body).toContain('- Hit rate is visible: after merge, needs production traffic')
      })
    ))

  it('sends an unmet criterion back once, and leaves it unsettled if it stays unmet', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()
        const unmet = { criterion: 'Works offline', status: 'not_met', detail: 'no service worker yet' }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1' },
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, criteria: [unmet] },
            'implemented/criteria': { criteria: [{ ...unmet, detail: 'out of scope for this repository' }] }
          },
          answers: { 'standing/unsettled': 'taken_over' },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(run.agentLaunches.filter(launch => launch.step === 'implemented/criteria')).toHaveLength(1)
        expect(run.agentLaunches.find(launch => launch.step === 'implemented/criteria')?.prompt).toContain(
          'such as an answer under Answers so far that put them out of scope; do not ask that Question again'
        )
        expect(Exit.isSuccess(run.result) && changed(run.result.value).settled).toBe(false)
        expect(opened[0]?.body).toContain('Criterion not met: Works offline (out of scope for this repository)')
      })
    ))

  it('merges the target branch in before each review, and leaves a conflict it could not settle unsettled', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, branch: 'develop' },
          outputs: {
            ...synced,
            'implemented/implement': implemented,
            'rallied/reviewed/sync': {
              status: 'conflict',
              files: ['src/cache.ts'],
              reason: 'Both sides rewrote the key',
              base: targetHead
            }
          },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(run.agentLaunches.find(launch => launch.step === 'rallied/reviewed/sync')).toMatchObject({
          agent: 'implementer',
          mergeTarget: 'develop'
        })
        expect(Exit.isSuccess(run.result) && changed(run.result.value).settled).toBe(false)
        expect(opened[0]?.body).toContain('Could not merge the target branch in round 1: src/cache.ts')
      })
    ))

  it('drops an earlier round it could not merge once a later round brings the branch up to date', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: {
            ...synced,
            'implemented/implement': implemented,
            'rallied/reviewed/sync': {
              status: 'conflict',
              files: ['src/cache.ts'],
              reason: 'Both sides rewrote the key',
              base: targetHead
            },
            'rallied/fixed/fix': fixed(),
            'rallied/reviewed#2/sync': { status: 'merged', settled: ['src/cache.ts'], base: targetHead }
          },
          verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
          children: {
            'rallied/reviewed/review': review([merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')]),
            'rallied/reviewed#2/review': review([])
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ revision: 'r2', settled: true })
        expect(opened[0]?.body).not.toContain('Could not merge the target branch')
      })
    ))

  it('names only the round that could not merge after the last round that brought the branch up to date', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const conflict = {
          status: 'conflict',
          files: ['src/cache.ts'],
          reason: 'Both sides rewrote the key',
          base: targetHead
        } as const

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: {
            ...synced,
            'implemented/implement': implemented,
            'rallied/reviewed/sync': conflict,
            'rallied/fixed/fix': fixed(),
            'rallied/reviewed#2/sync': { status: 'merged', settled: ['src/cache.ts'], base: targetHead },
            'rallied/fixed#2/fix': fixed(),
            'rallied/reviewed#3/sync': conflict
          },
          verifications: {
            'rallied/reviewed/verify': passing('r1'),
            'rallied/reviewed#2/verify': passing('r2'),
            'rallied/reviewed#3/verify': passing('r3')
          },
          children: {
            'rallied/reviewed/review': review([merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')]),
            'rallied/reviewed#2/review': review([merged('blocker', 'src/cache.ts', 52, 'The cache never expires')]),
            'rallied/reviewed#3/review': review([])
          },
          activities
        })

        expect(Exit.isSuccess(run.result) && changed(run.result.value).settled).toBe(false)
        expect(opened[0]?.body).toContain('Could not merge the target branch in round 3: src/cache.ts')
        expect(opened[0]?.body).not.toContain('in round 1')
      })
    ))

  it("continues a Task's open ChangeRequest branch, fixing forward from the proof the branch already holds", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(build, {
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://code.example/acme/app/pull/7',
              branch: 'kitman/KIT-7/run-1',
              targetBranch: 'main',
              lastRunId: 'run-1',
              lastRunStatus: 'failed'
            }
          },
          input: {
            taskId: 'task-1',
            outcome: 'bug',
            land: false
          },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'The second commit added it', revision: 'r-test' },
            'implemented/implement': { ...implemented, criteria: [] },
            'implemented/criteria': { criteria: [] }
          },
          verifications: {
            'reproduced/verify': verified('r-test', [check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        const brief = run.agentLaunches.find(launch => launch.step === 'implemented/implement')?.prompt ?? ''

        expect(brief).toContain('This continues the work on kitman/KIT-7/run-1')
        expect(brief).toContain('Fix forward from there.')
        expect(run.agentLaunches.find(launch => launch.step === 'reproduced/reproduce')?.prompt).toContain(
          'Find the commit on this branch'
        )
        expect(run.verifyLaunches.find(launch => launch.step === 'reproduced/verify')).toMatchObject({
          revision: 'r-test'
        })
        // The bug settles: its check failed where the test went in and passes on the fixed head.
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
        expect(opened).toHaveLength(1)
      })
    ))

  it('does not take a continued branch head that already holds the fix as the tree before it (KIT-912)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://code.example/acme/app/pull/7',
              branch: 'kitman/KIT-7/run-1',
              targetBranch: 'main',
              lastRunId: 'run-1',
              lastRunStatus: 'failed'
            }
          },
          input: { taskId: 'task-1', outcome: 'bug', land: false },
          outputs: {
            ...synced,
            // The branch has a commit with the test and not the fix, but the agent names no revision.
            'reproduced/reproduce': { check: regression, summary: 'The earlier Run added it' },
            'implemented/implement': { ...implemented, criteria: [] },
            'implemented/criteria': { criteria: [] }
          },
          verifications: {
            'reproduced/verify': verified('r-fixed', [check('regression', 'passed')]),
            'rallied/reviewed/verify': verified('r-fixed', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        const reproducedVisit = run.visits.find(visit => visit.step === 'reproduced')

        expect(
          reproducedVisit?.status === 'succeeded' &&
            reproducedVisit.outcome === 'Reproduced' &&
            JSON.stringify(reproducedVisit.result).includes('"name":"regression"') &&
            JSON.stringify(reproducedVisit.result).includes('"status":"passed"')
        ).toBe(false)
        expect(JSON.stringify(Exit.isSuccess(run.result) ? run.result.value : null)).not.toContain(
          'does not fail on the base tree'
        )
      })
    ))

  it('asks for the commit before the fix when a continued branch head passes the reproducing check, and settles on it (KIT-912)', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://code.example/acme/app/pull/7',
              branch: 'kitman/KIT-7/run-1',
              targetBranch: 'main',
              lastRunId: 'run-1',
              lastRunStatus: 'failed'
            }
          },
          input: { taskId: 'task-1', outcome: 'bug', land: false },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'The earlier Run added it' },
            'reproduced/before': { revision: 'r-test' },
            'implemented/implement': { ...implemented, criteria: [] },
            'implemented/criteria': { criteria: [] }
          },
          verifications: {
            'reproduced/verify': verified('r-fixed', [check('regression', 'passed')]),
            'reproduced/verify-before': verified('r-test', [check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r-fixed', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        expect(run.agentLaunches.find(launch => launch.step === 'reproduced/before')?.prompt).toContain(
          '`regression` passed on the branch head, tree tree-r-fixed'
        )
        expect(run.verifyLaunches.find(launch => launch.step === 'reproduced/verify-before')).toMatchObject({
          revision: 'r-test',
          extra: [regression]
        })
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it('takes the target branch into a continued branch before its first check, KIT-1711', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const scripted: NonNullable<TestLoopScript['outputs']> = {
          ...synced,
          'reproduced/reproduce': { check: regression, summary: 'The earlier Run added it' },
          'implemented/implement': { ...implemented, criteria: [] },
          'implemented/criteria': { criteria: [] }
        }

        const run = yield* testLoop(build, {
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://code.example/acme/app/pull/7',
              branch: 'kitman/KIT-7/run-1',
              targetBranch: 'main',
              lastRunId: 'run-1',
              lastRunStatus: 'failed'
            }
          },
          input: { taskId: 'task-1', outcome: 'bug', land: false },
          // Merges the target in whichever Step asks for it.
          outputs: new Proxy(scripted, {
            get: (outputs, step) => outputs[String(step)] ?? { status: 'merged', settled: [], base: targetHead }
          }),
          verifications: {
            'reproduced/verify': verified('r0', [check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        const ran = run.steps.map(({ name }) => name)
        const firstCheck = ran.indexOf(run.verifyLaunches[0]?.step ?? '')

        const mergedBefore = run.agentLaunches.filter(
          ({ step, mergeTarget }) => mergeTarget === 'main' && ran.indexOf(step) < firstCheck
        )

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.verifyLaunches[0]?.step).toBe('reproduced/verify')
        expect(mergedBefore).toHaveLength(1)
      })
    ))

  it('runs nothing extra when a continued branch is already up to date with its target, KIT-1711', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { noted, activities } = host()

        const run = yield* testLoop(build, {
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://code.example/acme/app/pull/7',
              branch: 'kitman/KIT-7/run-1',
              targetBranch: 'main',
              lastRunId: 'run-1',
              lastRunStatus: 'failed'
            }
          },
          input: { taskId: 'task-1', outcome: 'bug', land: false },
          outputs: {
            ...synced,
            'reproduced/reproduce': { check: regression, summary: 'The earlier Run added it' },
            'implemented/implement': { ...implemented, criteria: [] },
            'implemented/criteria': { criteria: [] }
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(noted).toEqual([])
        expect(run.agentLaunches.find(launch => launch.step === 'reproduced/reproduce')?.prompt).not.toContain(
          'Kitman merged'
        )
        expect(run.verifyLaunches.map(launch => launch.step)).toEqual([
          'reproduced/verify',
          'implemented/declared',
          'rallied/reviewed/verify'
        ])
      })
    ))

  it('records conflict resolution and unresolved conflicts when syncing a continued branch, KIT-1711', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const continuing = {
          changeRequestId: 'cr-1',
          number: '7',
          url: 'https://code.example/acme/app/pull/7',
          branch: 'kitman/KIT-7/run-1',
          targetBranch: 'main',
          lastRunId: 'run-1',
          lastRunStatus: 'failed'
        }

        const resolvedHost = host()

        const resolvedRun = yield* testLoop(build, {
          context: { continuing },
          input: { taskId: 'task-1', outcome: 'bug', land: false },
          outputs: {
            ...synced,
            sync: { status: 'merged', settled: ['src/cache.ts'], base: targetHead },
            'reproduced/reproduce': { check: regression, summary: 'The earlier Run added it' },
            'implemented/implement': { ...implemented, criteria: [] },
            'implemented/criteria': { criteria: [] }
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities: resolvedHost.activities
        })

        expect(Exit.isSuccess(resolvedRun.result)).toBe(true)
        expect(resolvedRun.agentLaunches.find(launch => launch.step === 'sync')).toMatchObject({
          agent: 'implementer',
          mergeTarget: 'main'
        })
        expect(resolvedHost.noted.map(entry => entry.text)).toContain(
          'Merged main into the branch before the first check and resolved conflicts in: src/cache.ts.'
        )

        const conflictHost = host()

        const conflictRun = yield* testLoop(build, {
          context: { continuing },
          input: { taskId: 'task-1', outcome: 'bug', land: false },
          outputs: {
            ...synced,
            sync: {
              status: 'conflict',
              files: ['src/cache.ts'],
              reason: 'Both sides rewrote the key',
              base: targetHead
            },
            'reproduced/reproduce': { check: regression, summary: 'The earlier Run added it' },
            'implemented/implement': { ...implemented, criteria: [] },
            'implemented/criteria': { criteria: [] }
          },
          verifications: {
            'reproduced/verify': verified('r0', [check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities: conflictHost.activities
        })

        expect(Exit.isFailure(conflictRun.result)).toBe(true)
        expect(Exit.isFailure(conflictRun.result) && JSON.stringify(conflictRun.result.cause)).toContain('BuildBlocked')
        expect(conflictHost.noted).toEqual([
          {
            kind: 'blocker',
            text: 'Could not merge main into the branch before the first check: src/cache.ts (Both sides rewrote the key).'
          }
        ])
        expect(conflictRun.agentLaunches.map(launch => launch.step)).toEqual(['sync'])
        expect(conflictHost.opened).toHaveLength(0)
      })
    ))

  it('reports a reproduction that no longer fails on the merged target and does not take it for a fix, KIT-1711', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { noted, opened, activities } = host()

        const run = yield* testLoop(build, {
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://code.example/acme/app/pull/7',
              branch: 'kitman/KIT-7/run-1',
              targetBranch: 'main',
              lastRunId: 'run-1',
              lastRunStatus: 'failed'
            }
          },
          input: { taskId: 'task-1', outcome: 'bug', land: false },
          outputs: {
            ...synced,
            sync: { status: 'merged', settled: [], base: targetHead },
            'reproduced/reproduce': { check: regression, summary: 'The earlier Run added it' },
            'reproduced/before': {},
            'implemented/implement': { ...implemented, criteria: [] },
            'implemented/criteria': { criteria: [] }
          },
          verifications: {
            'reproduced/verify': verified('r-merged', [check('regression', 'passed')]),
            'rallied/reviewed/verify': verified('r-merged', [check('regression', 'passed')])
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(run.agentLaunches.find(launch => launch.step === 'reproduced/before')?.prompt).toContain(
          'after merging `main`'
        )
        expect(noted.map(entry => entry.text)).toContain(
          'regression no longer fails on main (tree tree-r-merged), so the reproduction is not taken for a fix.'
        )
        expect(Exit.isSuccess(run.result)).toBe(true)

        if (Exit.isSuccess(run.result)) {
          expect(changed(run.result.value).settled).toBe(false)
          expect(changed(run.result.value).unsettled).toContain(
            'regression no longer fails on main (tree tree-r-merged), so the reproduction is not taken for a fix'
          )
        }

        expect(opened[0]?.body).toContain(
          'regression no longer fails on main (tree tree-r-merged), so the reproduction is not taken for a fix'
        )
      })
    ))

  it('runs the checks the agent suggests on a repository with none approved, and labels them in the ChangeRequest', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, checks: [{ name: 'test', command: 'bun test' }] }
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(Exit.isSuccess(run.result) && changed(run.result.value).settled).toBe(true)
        expect(opened[0]?.body).toContain('| test (suggested by the agent) | `bun test` | passed |')
        expect(opened[0]?.body).toContain("these are the agent's suggestions")
      })
    ))

  describe('on a base branch without checks, where the implementer named none (KIT-1486)', () => {
    const added = [
      { name: 'lint', command: 'mise run lint' },
      { name: 'test', command: 'mise run test' }
    ]

    const buildOn = (
      declared: ReturnType<typeof scriptedFailure> | VerifyResult,
      outputs: { readonly [step: string]: Schema.Json },
      verifications: { readonly [step: string]: ReturnType<typeof scriptedFailure> | VerifyResult } = {}
    ) =>
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented, ...outputs },
          verifications: { 'implemented/declared': declared, ...verifications },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        return { run, opened, asked: run.agentLaunches.filter(launch => launch.step === 'implemented/checks') }
      })

    const noChecks = scriptedFailure('Any words', 'NoChecks')

    it('asks it for them once before the verify, which runs them as suggested checks', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, opened, asked } = yield* buildOn(noChecks, { 'implemented/checks': { checks: added } })

          expect(asked).toHaveLength(1)
          expect(run.verifyLaunches).toEqual([
            { step: 'implemented/declared', tier: 'inner', checks: [], resourceClass: 'io' },
            { step: 'rallied/reviewed/verify', tier: 'inner', changedSince: upToDate.base, suggested: added }
          ])
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
          expect(opened[0]?.body).toContain('| test (suggested by the agent) | `mise run test` | passed |')
        })
      ))

    it('asks it again after an empty list, and only once when it still names none', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, asked } = yield* buildOn(
            noChecks,
            { 'implemented/implement': { ...implemented, checks: [] }, 'implemented/checks': { checks: [] } },
            { 'rallied/reviewed/verify': noChecks }
          )

          expect(asked).toHaveLength(1)
          expect(Exit.isFailure(run.result)).toBe(true)
        })
      ))

    it('does not ask when the base branch has checks, or when only the words of a failure say it has none', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const worded = scriptedFailure('The repository has no kitman.config.ts and no conventional checks')

          for (const declared of [verified('head', []), worded]) {
            const { run, asked } = yield* buildOn(declared, {}, { 'rallied/reviewed/verify': passing('r1') })

            expect(asked).toEqual([])
            expect(run.verifyLaunches.at(-1)).toEqual({
              step: 'rallied/reviewed/verify',
              tier: 'inner',
              changedSince: upToDate.base
            })
            expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true })
          }
        })
      ))

    it('neither reads the base branch nor asks when the implementer named its checks', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, asked } = yield* buildOn(noChecks, {
            'implemented/implement': { ...implemented, checks: added }
          })

          expect(asked).toEqual([])
          expect(run.verifyLaunches).toEqual([
            { step: 'rallied/reviewed/verify', tier: 'inner', changedSince: upToDate.base, suggested: added }
          ])
        })
      ))

    it('tells the implementer that the checks its own change adds are not on the base branch yet', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* buildOn(noChecks, { 'implemented/checks': { checks: added } })
          const prompt = run.agentLaunches.find(launch => launch.step === 'implemented/implement')?.prompt

          expect(prompt).toContain('before your change')
          expect(prompt).toContain('the checks your change adds')
        })
      ))
  })

  it('implements a plan-reviewed Task as the planned-implementer, and runs every other Step as the implementer', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const agents = (planReviewed: boolean | undefined) =>
          testLoop(build, {
            context: buildContext,
            input: {
              taskId: 'task-1',
              outcome: 'bug',
              land: false,
              ...(planReviewed === undefined ? undefined : { planReviewed })
            },
            outputs: {
              ...synced,
              'reproduced/reproduce': { check: regression, summary: 'Added the failing test' },
              'implemented/implement': implemented,
              'implemented/criteria': { criteria: [] },
              'rallied/fixed/fix': fixed()
            },
            verifications: {
              'reproduced/verify': verified('r0', [check('regression', 'failed')]),
              'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')]),
              'rallied/reviewed#2/verify': verified('r2', [check('regression', 'passed')])
            },
            children: {
              'rallied/reviewed/review': review([merged('major', 'src/cache.ts', 4, 'The key misses the locale')]),
              'rallied/reviewed#2/review': review([])
            },
            activities: host().activities
          }).pipe(
            Effect.map(run => {
              expect(Exit.isSuccess(run.result)).toBe(true)

              return run.agentLaunches.map(({ step, agent }) => [step, agent])
            })
          )

        const stepsWith = (implementing: string) => [
          ['reproduced/reproduce', 'implementer'],
          ['implemented/implement', implementing],
          ['implemented/criteria', 'implementer'],
          ['rallied/reviewed/sync', 'implementer'],
          ['rallied/fixed/fix', 'implementer'],
          ['rallied/reviewed#2/sync', 'implementer']
        ]

        expect(yield* agents(true)).toEqual(stepsWith('planned-implementer'))
        expect(yield* agents(false)).toEqual(stepsWith('implementer'))
        expect(yield* agents(undefined)).toEqual(stepsWith('implementer'))
      })
    ))

  it("leaves a Rebuild to find out for itself whether it is the Task's first implementation", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1', planReviewed: true, maxRounds: 1 },
          outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [] } },
          answers: { 'standing/unsettled': 'build_again', 'standing#2/unsettled': 'taken_over' },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: {
            'rallied/reviewed/review': review([merged('major', 'src/cache.ts', 4, 'The key misses the locale')]),
            'standing/rebuild': scriptedFailure('stop here')
          },
          activities: host().activities
        })

        const rebuild = run.childLaunches.find(child => child.step === 'standing/rebuild')

        expect(rebuild?.input).toMatchObject({ taskId: 'task-1', changeRequestId: 'cr-1' })
        expect(rebuild?.input).not.toHaveProperty('planReviewed')
      })
    ))

  describe('of a Task whose acceptance criteria a person edits during the Run', () => {
    const kept = { criterion: 'Prints totals', status: 'met', detail: 'src/totals.test.ts' }

    const moved = {
      criterion: 'The top costs in the report are filed as Tasks in the 0.12.0 Project',
      status: 'not_met',
      detail: 'no Tasks filed'
    }

    const criteriaNow = (...criteria: readonly string[]) => ({ acceptanceCriteria: criteria })

    const answered = {
      ...synced,
      'implemented/implement': { ...implemented, criteria: [kept, moved] },
      'implemented/criteria': { criteria: [kept, moved] }
    }

    const movedUnmet = review([], [], { met: false, unmet: [moved.criterion] })

    const output = (run: { readonly result: Exit.Exit<BuildOutput, unknown> }) => {
      if (Exit.isFailure(run.result)) throw new Error(String(run.result.cause))

      return changed(run.result.value)
    }

    const inputOf = (
      run: { readonly childLaunches: readonly { readonly step: string; readonly input: unknown }[] },
      step: string
    ) => run.childLaunches.find(child => child.step === step)?.input

    it('judges the criteria the Task has at its end afresh, and lands past one a person removed after the last review', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const building = (final: ReturnType<typeof criteriaNow>) => {
            const { opened, approvals, activities } = host()

            return Effect.map(
              testLoop(build, {
                context: buildContext,
                input: { taskId: 'task-1', outcome: 'feature', land: false, maxRounds: 1 },
                outputs: {
                  ...answered,
                  'rallied#2/reviewed/sync': upToDate,
                  'reanswered/reanswer': { criteria: [kept, moved] }
                },
                hostSteps: {
                  'criteria:start': criteriaNow(kept.criterion, moved.criterion),
                  'rallied/reviewed/criteria': criteriaNow(kept.criterion, moved.criterion),
                  'currentCriteria/read': final,
                  'rallied#2/reviewed/criteria': final,
                  'currentCriteria#2/read': final
                },
                verifications: {
                  'rallied/reviewed/verify': passing('r1'),
                  'rallied#2/reviewed/verify': passing('r1')
                },
                children: { 'rallied/reviewed/review': movedUnmet, 'rallied#2/reviewed/review': review([]) },
                activities
              }),
              run => ({ run, opened, approvals })
            )
          }

          const edited = yield* building(criteriaNow(kept.criterion))

          expect(output(edited.run)).toMatchObject({
            settled: true,
            unsettled: [],
            criteria: [kept],
            judgedCriteria: [kept.criterion]
          })
          expect(edited.opened[0]?.body).not.toContain(moved.criterion)
          // The approval names the fresh review, whose stored Output judged the criteria the Task has now.
          expect(edited.approvals).toEqual([
            { changeRequestId: 'cr-1', head: 'r1', review: 'rallied#2/reviewed/review' }
          ])

          const fresh = inputOf(edited.run, 'rallied#2/reviewed/review')

          expect(fresh).not.toHaveProperty('scope')
          expect(fresh).toMatchObject({ criteriaEdited: true })
          expect(JSON.stringify(fresh)).not.toContain(moved.criterion)
          expect(edited.run.agentLaunches.find(launch => launch.step === 'reanswered/reanswer')?.prompt).toContain(
            `- ${kept.criterion}`
          )

          const unedited = yield* building(criteriaNow(kept.criterion, moved.criterion))

          expect(output(unedited.run)?.unsettled).toEqual(
            expect.arrayContaining([
              `Criterion not met: ${moved.criterion} (${moved.detail})`,
              `Review found the scope unmet: ${moved.criterion}`
            ])
          )
          expect(unedited.run.steps.map(step => step.name)).not.toContain('rallied#2/reviewed/review')
          expect(unedited.approvals).toEqual([])
        })
      ))

    it('reads the criteria of the Task the Run is on when its Input names none', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* testLoop(build, {
            context: buildContext,
            input: { ...words, maxRounds: 1 },
            outputs: { ...answered, 'rallied#2/reviewed/sync': upToDate, 'reanswered/reanswer': { criteria: [kept] } },
            hostSteps: {
              'criteria:start': criteriaNow(kept.criterion, moved.criterion),
              'rallied/reviewed/criteria': criteriaNow(kept.criterion, moved.criterion),
              'currentCriteria/read': criteriaNow(kept.criterion),
              'rallied#2/reviewed/criteria': criteriaNow(kept.criterion),
              'currentCriteria#2/read': criteriaNow(kept.criterion)
            },
            verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied#2/reviewed/verify': passing('r1') },
            children: { 'rallied/reviewed/review': movedUnmet, 'rallied#2/reviewed/review': review([]) },
            activities: host().activities
          })

          expect(output(run)).toMatchObject({ settled: true, unsettled: [], criteria: [kept] })
        })
      ))

    it('judges again a criterion a person put back after a review judged the Task without it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const both = criteriaNow(kept.criterion, moved.criterion)
          const { approvals, activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: { taskId: 'task-1', outcome: 'feature', land: false, maxRounds: 1 },
            outputs: {
              ...synced,
              'implemented/implement': { ...implemented, criteria: [kept, { ...moved, status: 'met' }] },
              'rallied#2/reviewed/sync': upToDate
            },
            hostSteps: {
              'criteria:start': both,
              'rallied/reviewed/criteria': criteriaNow(kept.criterion),
              'currentCriteria/read': both,
              'rallied#2/reviewed/criteria': both,
              'currentCriteria#2/read': both
            },
            verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied#2/reviewed/verify': passing('r1') },
            children: { 'rallied/reviewed/review': review([]), 'rallied#2/reviewed/review': movedUnmet },
            activities
          })

          expect(inputOf(run, 'rallied/reviewed/review')).toMatchObject({ criteriaEdited: true })
          // The implementer answered the criteria the Task has again, so it is not asked again.
          expect(run.steps.map(step => step.name)).not.toContain('reanswered/reanswer')
          expect(output(run)).toMatchObject({ settled: false })
          expect(output(run).unsettled).toContain(`Review found the scope unmet: ${moved.criterion}`)
          expect(approvals).toEqual([])
        })
      ))

    it('stops having a criterion removed during its rally judged, and counts its convergence from then', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* testLoop(build, {
            context: buildContext,
            input: { taskId: 'task-1', outcome: 'feature', land: false, taskOutOfScope: ['Exports to PDF'] },
            outputs: { ...answered, 'rallied/fixed/fix': fixed(), 'reanswered/reanswer': { criteria: [kept] } },
            hostSteps: {
              'criteria:start': criteriaNow(kept.criterion, moved.criterion),
              'rallied/reviewed/criteria': criteriaNow(kept.criterion, moved.criterion),
              'rallied/reviewed#2/criteria': criteriaNow(kept.criterion),
              'currentCriteria/read': criteriaNow(kept.criterion),
              'currentCriteria#2/read': criteriaNow(kept.criterion)
            },
            verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
            children: { 'rallied/reviewed/review': movedUnmet, 'rallied/reviewed#2/review': review([]) },
            activities: host().activities
          })

          expect(inputOf(run, 'rallied/reviewed/review')).toMatchObject({ unmetCriteria: [moved.criterion] })

          const second = inputOf(run, 'rallied/reviewed#2/review')

          expect(second).toMatchObject({ criteriaEdited: true, metCriteria: [kept.criterion] })
          expect(second).not.toHaveProperty('scope')
          expect(second).not.toHaveProperty('unmetCriteria')
          expect(output(run)).toMatchObject({ settled: true, unsettled: [], blockingCounts: [0] })
        })
      ))

    it('lands nothing while the criteria keep changing after each review', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { approvals, activities } = host()
          const reads = [kept.criterion, moved.criterion, 'Prints totals per region', 'Prints totals in EUR']

          const run = yield* testLoop(build, {
            context: buildContext,
            input: { taskId: 'task-1', outcome: 'feature', land: false, maxRounds: 1 },
            outputs: {
              ...answered,
              'rallied#2/reviewed/sync': upToDate,
              'rallied#3/reviewed/sync': upToDate,
              'reanswered/reanswer': { criteria: [kept] },
              'reanswered#2/reanswer': { criteria: [kept] }
            },
            hostSteps: {
              'criteria:start': criteriaNow(kept.criterion, moved.criterion),
              'rallied/reviewed/criteria': criteriaNow(kept.criterion, moved.criterion),
              'currentCriteria/read': criteriaNow(kept.criterion, reads[2] ?? ''),
              'rallied#2/reviewed/criteria': criteriaNow(kept.criterion, reads[2] ?? ''),
              'currentCriteria#2/read': criteriaNow(kept.criterion, reads[3] ?? ''),
              'rallied#3/reviewed/criteria': criteriaNow(kept.criterion, reads[3] ?? ''),
              'currentCriteria#3/read': criteriaNow(kept.criterion)
            },
            verifications: {
              'rallied/reviewed/verify': passing('r1'),
              'rallied#2/reviewed/verify': passing('r1'),
              'rallied#3/reviewed/verify': passing('r1')
            },
            children: {
              'rallied/reviewed/review': review([]),
              'rallied#2/reviewed/review': review([]),
              'rallied#3/reviewed/review': review([])
            },
            activities
          })

          expect(output(run)).toMatchObject({
            settled: false,
            unsettled: [expect.stringContaining("The Task's acceptance criteria changed again after each review")]
          })
          expect(approvals).toEqual([])
        })
      ))

    const blocker = merged('major', 'src/cache.ts', 4, 'The key misses the locale')

    const waiting = (answer: string, waited: ReturnType<typeof criteriaNow>) => {
      const maxRebuilds = answer === 'mark_blocked' ? 0 : 1
      const { activities, noted } = host()
      const both = criteriaNow(kept.criterion, moved.criterion)
      const landedConductor = { status: 'merged' as const, reason: 'Merged at m1', fixRounds: 0, replies: 0 }

      const rejudged = {
        changeRequest: { id: 'cr-1', number: '7', url: 'https://code.example/acme/app/pull/7' },
        revision: 'r2',
        tree: 'tree-r2',
        settled: true,
        unsettled: [],
        rounds: 1,
        stopped: 'settled',
        criteria: [kept],
        judgedCriteria: [kept.criterion],
        next: { changeRequestId: 'cr-1' }
      }

      return Effect.map(
        testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1', outcome: 'feature', maxRounds: 1, maxRebuilds },
          outputs: answered,
          hostSteps: {
            'criteria:start': both,
            'rallied/reviewed/criteria': both,
            'currentCriteria/read': both,
            'standing/criteria': waited
          },
          answers: { 'standing/unsettled': answer },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: {
            'rallied/reviewed/review': { ...review([blocker]), scope: { met: false, unmet: [moved.criterion] } },
            'standing/rejudge': rejudged,
            'standing/rebuild': scriptedFailure('stop here'),
            'landed/land': landedConductor
          },
          activities
        }),
        run => ({ run, noted })
      )
    }

    it('judges the change again, given nothing that stood, when a criterion is removed while its Question waits', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const answer of ['mark_blocked', 'build_again']) {
            const { run, noted } = yield* waiting(answer, criteriaNow(kept.criterion))
            const rejudge = run.childLaunches.find(child => child.step === 'standing/rejudge')

            expect(run.questions.find(question => question.step === 'standing/unsettled')?.prompt).toContain(
              moved.criterion
            )
            expect(rejudge).toMatchObject({
              loop: 'build',
              input: { taskId: 'task-1', changeRequestId: 'cr-1', land: false }
            })
            expect(rejudge?.constraints ?? []).toEqual([])
            expect(rejudge?.input).not.toHaveProperty('scope')
            expect(rejudge?.input).not.toHaveProperty('earlier')
            expect(rejudge?.input).not.toHaveProperty('reviewed')
            expect(noted).toEqual([])
            expect(run.childLaunches.map(child => child.step)).not.toContain('standing/rebuild')
            expect(output(run)).toMatchObject({ settled: true, unsettled: [], landed: { status: 'merged' } })
          }
        })
      ))

    it('has a review after an edit judge afresh the findings an earlier review judged on other criteria', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* testLoop(build, {
            context: buildContext,
            input: { taskId: 'task-1', outcome: 'feature', land: false, maxRounds: 1 },
            outputs: { ...answered, 'rallied#2/reviewed/sync': upToDate, 'reanswered/reanswer': { criteria: [kept] } },
            hostSteps: {
              'criteria:start': criteriaNow(kept.criterion, moved.criterion),
              'rallied/reviewed/criteria': criteriaNow(kept.criterion, moved.criterion),
              'currentCriteria/read': criteriaNow(kept.criterion),
              'rallied#2/reviewed/criteria': criteriaNow(kept.criterion),
              'currentCriteria#2/read': criteriaNow(kept.criterion)
            },
            verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied#2/reviewed/verify': passing('r1') },
            children: { 'rallied/reviewed/review': review([blocker]), 'rallied#2/reviewed/review': review([]) },
            activities: host().activities
          })

          expect(inputOf(run, 'rallied#2/reviewed/review')).toMatchObject({
            criteriaEdited: true,
            earlier: [expect.objectContaining({ id: blocker.id })]
          })
        })
      ))

    it('has a rebuild judge afresh what the earlier review judged on criteria the Task no longer has', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* testLoop(build, {
            context: buildContext,
            input: {
              taskId: 'task-1',
              outcome: 'feature',
              land: false,
              maxRounds: 1,
              reviewed: 'r0',
              earlier: [blocker],
              scope: { met: false, unmet: [moved.criterion] },
              judgedCriteria: [kept.criterion, moved.criterion]
            },
            outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [kept] } },
            hostSteps: {
              'criteria:start': criteriaNow(kept.criterion),
              'rallied/reviewed/criteria': criteriaNow(kept.criterion),
              'currentCriteria/read': criteriaNow(kept.criterion)
            },
            verifications: { 'rallied/reviewed/verify': passing('r1') },
            children: { 'rallied/reviewed/review': review([]) },
            activities: host().activities
          })

          const first = inputOf(run, 'rallied/reviewed/review')

          expect(first).toMatchObject({ criteriaEdited: true, earlier: [expect.objectContaining({ id: blocker.id })] })
          expect(first).not.toHaveProperty('scope')
          expect(output(run)).toMatchObject({ settled: true, unsettled: [] })
        })
      ))

    it('tells a Build again the criteria the review it fixes judged', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* waiting('build_again', criteriaNow(kept.criterion, moved.criterion))

          expect(inputOf(run, 'standing/rebuild')).toMatchObject({
            judgedCriteria: [kept.criterion, moved.criterion]
          })
        })
      ))

    it('acts on the answer when the criteria are as the last review judged them', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, noted } = yield* waiting('mark_blocked', criteriaNow(moved.criterion, kept.criterion))

          expect(run.childLaunches.map(child => child.step)).not.toContain('standing/rejudge')
          expect(noted).toEqual([{ kind: 'blocker', text: expect.stringContaining(moved.criterion) }])
          expect(Exit.isFailure(run.result)).toBe(true)
        })
      ))
  })

  it('retries an implementer Output that does not decode once, with the error in its brief', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': { summary: 'no title' } },
          sentBack: { 'implemented/implement': [implemented] },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(run.agentLaunches.filter(launch => launch.step === 'implemented/implement')[1]?.prompt).toContain(
          'Your last Output was refused'
        )
        expect(opened).toHaveLength(1)
      })
    ))

  describe('of a Task with an Out of scope list', () => {
    const taskOutOfScope = ['Password reset', 'SAML']
    const unmet = { criterion: 'Works offline', status: 'not_met', detail: 'SAML needs the network' }
    const inSaml = { ...unmet, outOfScope: 2 }
    const apart = { ...merged('major', 'src/saml.ts', 3, 'Ignores the audience'), item: 'SAML' }
    const apartLine = '- src/saml.ts:3 (major): Ignores the audience (Out of scope: SAML)'
    const unmetLine = `Criterion not met: ${unmet.criterion} (${unmet.detail})`

    const waiving = (part: string, item = 'SAML') => ({
      ...review([]),
      scope: {
        met: true,
        unmet: [],
        outOfScope: [{ part, item }],
        criteria: [{ criterion: part, status: 'out_of_scope', item }]
      }
    })

    const building = (script: Partial<TestLoopScript>, criteria: readonly Schema.Json[] = []) => {
      const { opened, approvals, activities } = host()

      return Effect.map(
        testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1', land: false, taskOutOfScope },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities,
          ...script,
          outputs: { ...synced, 'implemented/implement': { ...implemented, criteria }, ...script.outputs }
        }),
        run => ({ run, opened, approvals })
      )
    }

    it('names the list to the implementer, and none for a Task without one', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const promptOf = (input: { readonly [field: string]: Schema.Json }) =>
            Effect.map(
              building({ input: { taskId: 'task-1', land: false, ...input } }),
              ({ run }) => run.agentLaunches.find(launch => launch.step === 'implemented/implement')?.prompt ?? ''
            )

          const prompt = yield* promptOf({ taskOutOfScope })

          expect(prompt).toContain("The Task's Out of scope list is these numbered cases. Do not build them")
          expect(prompt).toContain('1. Password reset\n2. SAML')
          expect(yield* promptOf({})).not.toContain('Out of scope')
        })
      ))

    it('settles past a major in an out-of-scope case, and lists it in the ChangeRequest', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, opened } = yield* building({
            children: { 'rallied/reviewed/review': { ...review([]), outOfScopeFindings: [apart] } }
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            settled: true,
            rounds: 1,
            unsettled: [],
            outOfScopeFindings: [{ id: apart.id }]
          })
          expect(run.agentLaunches.map(launch => launch.step)).not.toContain('rallied/fixed/fix')
          expect(opened[0]?.body).toContain(`## Out of scope\n\n${apartLine}`)
        })
      ))

    it('gives each review those before it kept apart, and lists what the last one did', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const blocker = merged('major', 'src/cache.ts', 40, 'The key ignores the locale')
          const moved = { ...blocker, item: 'SAML' }

          const { run, opened } = yield* building({
            outputs: { 'rallied/fixed/fix': fixed(), 'rallied/fixed#2/fix': fixed() },
            verifications: {
              'rallied/reviewed/verify': passing('r1'),
              'rallied/reviewed#2/verify': passing('r2'),
              'rallied/reviewed#3/verify': passing('r3')
            },
            children: {
              'rallied/reviewed/review': { ...review([blocker]), outOfScopeFindings: [apart] },
              'rallied/reviewed#2/review': {
                ...review([merged('major', 'src/key.ts', 1, 'Drops the key')]),
                outOfScopeFindings: [apart, moved]
              },
              'rallied/reviewed#3/review': { ...review([]), outOfScopeFindings: [moved] }
            }
          })

          const given = (step: string) => run.childLaunches.find(child => child.step === step)?.input

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            settled: true,
            rounds: 3,
            outOfScopeFindings: [moved]
          })
          expect(given('rallied/reviewed/review')).not.toHaveProperty('outOfScopeFindings')
          expect(given('rallied/reviewed#2/review')).toMatchObject({ outOfScopeFindings: [apart] })
          expect(given('rallied/reviewed#3/review')).toMatchObject({ outOfScopeFindings: [apart, moved] })
          expect(opened[0]?.body).toContain(`- ${moved.id} (major): ${moved.detail} (Out of scope: SAML)\n\n`)
          expect(opened[0]?.body).not.toContain(apartLine)
        })
      ))

    it('lists them when the fix round leaves the tree as it was', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const broken = verified('r1', [check('test', 'failed')])

          const { opened } = yield* building({
            outputs: { 'rallied/fixed/fix': fixed() },
            verifications: { 'rallied/reviewed/verify': broken, 'rallied/reviewed#2/verify': broken },
            children: { 'rallied/reviewed/review': { ...review([]), outOfScopeFindings: [apart] } }
          })

          expect(opened[0]?.body).toContain(apartLine)
        })
      ))

    it('keeps listing those of the Build it fixes, and gives them to the Build that fixes it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, opened } = yield* building({
            input: { taskId: 'task-1', maxRounds: 1, maxRebuilds: 1, taskOutOfScope, outOfScopeFindings: [apart] },
            children: {
              'rallied/reviewed/review': {
                ...review([merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')]),
                outOfScopeFindings: [apart]
              }
            },
            fullAuto: true
          })

          expect(opened[0]?.body).toContain(apartLine)
          expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
            outOfScopeFindings: [apart]
          })
          expect(run.childLaunches.find(child => child.step === 'standing/rebuild')?.input).toMatchObject({
            outOfScopeFindings: [{ id: apart.id }]
          })
        })
      ))

    it('settles past a criterion the implementer puts in a listed case once Review agrees', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, opened, approvals } = yield* building(
            {
              children: {
                'rallied/reviewed/review': {
                  ...waiving(unmet.criterion),
                  scope: { ...waiving(unmet.criterion).scope, afterMerge: ['Scales'] }
                }
              }
            },
            [
              inSaml,
              { criterion: 'Works', status: 'met', detail: 'a test' },
              { criterion: 'Scales', status: 'after_merge', detail: 'needs production traffic' }
            ]
          )

          // An after-merge answer is not passed off as met.
          expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
            unmetCriteria: [unmet.criterion],
            metCriteria: ['Works'],
            afterMergeCriteria: ['Scales']
          })

          expect(run.agentLaunches.map(launch => launch.step)).not.toContain('implemented/criteria')
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
          expect(approvals).toHaveLength(1)
          expect(opened[0]?.body).toContain(
            '## Acceptance criteria\n\n- Works offline: not met, SAML needs the network (Out of scope: SAML)'
          )
          expect(opened[0]?.body).toContain(
            '- Criterion Works offline: not met, SAML needs the network (proposed Out of scope: SAML)'
          )

          // A case Review does not agree to is only proposed, and the criterion reads not met.
          const rejected = yield* building(
            {
              input: { taskId: 'task-1', land: false, taskOutOfScope, maxRounds: 1 },
              children: { 'rallied/reviewed/review': review([], [], { met: false, unmet: [unmet.criterion] }) }
            },
            [inSaml]
          )

          expect(rejected.opened[0]?.body).toContain(
            '## Acceptance criteria\n\n- Works offline: not met, SAML needs the network (proposed Out of scope: SAML)'
          )
          expect(rejected.opened[0]?.body).not.toContain('needs the network (Out of scope: SAML)')
        })
      ))

    it('settles past a criterion only Review puts in a listed case', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, opened } = yield* building(
            {
              outputs: { 'implemented/criteria': { criteria: [unmet] } },
              children: { 'rallied/reviewed/review': waiving(unmet.criterion) }
            },
            [unmet]
          )

          expect(run.agentLaunches.find(launch => launch.step === 'implemented/criteria')?.prompt).toContain('2. SAML')
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
          expect(opened[0]?.body).toContain('## Out of scope\n\n- Works offline (Out of scope: SAML)')
        })
      ))

    it('keeps a criterion Review puts in a case off what is unsettled, unmarked, while another worded otherwise holds the Build', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const other = { criterion: 'Prints totals', status: 'not_met', detail: 'no printer' }

          for (const answer of [unmet, inSaml]) {
            const { run, approvals } = yield* building(
              {
                input: { taskId: 'task-1', land: false, taskOutOfScope, maxRounds: 1 },
                outputs: { 'implemented/criteria': { criteria: [answer, other] } },
                children: {
                  'rallied/reviewed/review': {
                    ...review([]),
                    scope: {
                      met: false,
                      unmet: ['Totals never reach the printer', other.criterion],
                      outOfScope: [{ part: unmet.criterion, item: 'SAML' }],
                      criteria: [
                        { criterion: unmet.criterion, status: 'out_of_scope', item: 'SAML' },
                        { criterion: other.criterion, status: 'open' }
                      ]
                    }
                  }
                }
              },
              [answer, other]
            )

            const output = Exit.isSuccess(run.result) ? changed(run.result.value) : undefined

            expect(output?.unsettled).toContain('Criterion not met: Prints totals (no printer)')
            expect(output?.unsettled.join('\n')).not.toContain(unmet.criterion)
            expect(output?.scope?.criteria).toEqual([
              { criterion: unmet.criterion, status: 'out_of_scope', item: 'SAML' },
              { criterion: other.criterion, status: 'open' }
            ])
            expect(approvals).toEqual([])
          }
        })
      ))

    it('settles a criterion done during the rally only when the review of the head that ships judges it met', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const totals = { criterion: 'Prints totals', status: 'not_met', detail: 'no printer yet' }

          const open = {
            met: false,
            unmet: [totals.criterion],
            criteria: [{ criterion: totals.criterion, status: 'open' }]
          }

          const judgedMet = { met: true, unmet: [], criteria: [{ criterion: totals.criterion, status: 'met' }] }

          const rallying = (last: { readonly [field: string]: Schema.Json }) =>
            building(
              {
                input: { taskId: 'task-1', land: false, taskOutOfScope, maxRounds: 2 },
                outputs: { 'implemented/criteria': { criteria: [totals] }, 'rallied/fixed/fix': fixed() },
                verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
                children: {
                  'rallied/reviewed/review': { ...review([]), scope: open },
                  'rallied/reviewed#2/review': { ...review([]), scope: last }
                }
              },
              [totals]
            )

          const done = yield* rallying(judgedMet)

          expect(done.run.childLaunches.find(child => child.step === 'rallied/reviewed#2/review')?.input).toMatchObject(
            {
              unmetCriteria: [totals.criterion]
            }
          )
          expect(Exit.isSuccess(done.run.result) && done.run.result.value).toMatchObject({
            settled: true,
            unsettled: [],
            revision: 'r2'
          })
          expect(done.approvals).toHaveLength(1)
          expect(done.opened[0]?.body).toContain(
            '- Prints totals: met, as Review judged it (answered not met: no printer yet)'
          )

          // A scope carried from an earlier head, which judged no criterion, does not settle it.
          const carried = yield* rallying({ met: true, unmet: [] })

          expect(Exit.isSuccess(carried.run.result) && changed(carried.run.result.value).unsettled).toContain(
            `Criterion not met: ${totals.criterion} (${totals.detail})`
          )
          expect(carried.approvals).toEqual([])
        })
      ))

    it('gives Review no criteria for a Task without the list', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* building(
            { input: { taskId: 'task-1', land: false }, outputs: { 'implemented/criteria': { criteria: [unmet] } } },
            [unmet]
          )

          expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).not.toHaveProperty(
            'unmetCriteria'
          )
          expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).not.toHaveProperty(
            'metCriteria'
          )
        })
      ))

    it("reports Review's judgement of a criterion the implementer answered met, not the claim", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const claimed = {
            criterion: 'Exports CSV offline',
            status: 'met',
            detail: 'a test'
          }

          const judged = (scope: Schema.Json) =>
            building(
              {
                input: {
                  taskId: 'task-1',
                  land: false,
                  taskOutOfScope,
                  maxRounds: 1
                },
                children: { 'rallied/reviewed/review': { ...review([]), scope } }
              },
              [claimed]
            )

          const apart = yield* judged({
            met: true,
            unmet: [],
            outOfScope: [{ part: claimed.criterion, item: 'SAML' }],
            criteria: [
              {
                criterion: claimed.criterion,
                status: 'out_of_scope',
                item: 'SAML'
              }
            ]
          })

          expect(apart.run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
            metCriteria: [claimed.criterion]
          })
          expect(apart.opened[0]?.body).toContain(
            '- Exports CSV offline: not done, as Review judged it (answered met: a test) (Out of scope: SAML)'
          )

          const open = yield* judged({
            met: false,
            unmet: [claimed.criterion],
            criteria: [{ criterion: claimed.criterion, status: 'open' }]
          })

          expect(open.opened[0]?.body).toContain(
            '- Exports CSV offline: not met, as Review judged it (answered met: a test)'
          )
        })
      ))

    it('holds a criterion not met unless the last review judges that very criterion met or in a listed case', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { scope: _, ...unjudged } = review([])
          const unmetScope = { met: false, unmet: ['Works offline'] }

          const held = [
            yield* building(
              {
                input: { taskId: 'task-1', land: false, taskOutOfScope, maxRounds: 1 },
                children: { 'rallied/reviewed/review': review([], [], unmetScope) }
              },
              [inSaml]
            ),
            yield* building({ children: { 'rallied/reviewed/review': unjudged } }, [inSaml]),
            yield* building(
              {
                input: { taskId: 'task-1', land: false, taskOutOfScope, maxRounds: 1 },
                children: { 'rallied/reviewed/review': review([], [], { met: true, unmet: ['Works offline'] }) }
              },
              [inSaml]
            ),
            yield* building(
              { input: { taskId: 'task-1', land: false }, outputs: { 'implemented/criteria': { criteria: [inSaml] } } },
              [inSaml]
            ),
            // A passing scope that judged no such criterion, as one carried from before the answer, does not cover it.
            ...(yield* Effect.forEach(
              [
                review([]),
                waiving('The app works without a network'),
                waiving(`${unmet.criterion}.`),
                waiving(unmet.criterion, 'Kerberos'),
                {
                  ...review([]),
                  scope: { met: true, unmet: [], criteria: [{ criterion: unmet.criterion, status: 'open' }] }
                }
              ],
              judged =>
                building(
                  {
                    input: { taskId: 'task-1', land: false, taskOutOfScope, maxRounds: 1 },
                    outputs: { 'implemented/criteria': { criteria: [unmet] } },
                    children: { 'rallied/reviewed/review': judged }
                  },
                  [inSaml]
                )
            )),
            yield* building(
              {
                input: { taskId: 'task-1', land: false, maxRounds: 1 },
                outputs: { 'implemented/criteria': { criteria: [unmet] } },
                children: { 'rallied/reviewed/review': waiving(unmet.criterion) }
              },
              [unmet]
            ),
            // Without the list, a criterion the seat reports by an answer stays unsettled, as before.
            yield* building(
              {
                input: { taskId: 'task-1', land: false, maxRounds: 1 },
                outputs: { 'implemented/criteria': { criteria: [unmet] } },
                children: {
                  'rallied/reviewed/review': {
                    ...review([]),
                    scope: { met: true, unmet: [], reported: [unmet.criterion] }
                  }
                }
              },
              [unmet]
            )
          ]

          for (const { run, approvals } of held) {
            expect(Exit.isSuccess(run.result) && changed(run.result.value).unsettled).toContain(unmetLine)
            expect(approvals).toEqual([])
          }

          // An exclusion of that very criterion, still listed, settles it though no criterion was judged this round.
          const excluded = yield* building(
            {
              input: { taskId: 'task-1', land: false, taskOutOfScope, maxRounds: 1 },
              outputs: { 'implemented/criteria': { criteria: [unmet] } },
              children: {
                'rallied/reviewed/review': {
                  ...review([]),
                  scope: { met: true, unmet: [], outOfScope: [{ part: unmet.criterion, item: 'SAML' }] }
                }
              }
            },
            [inSaml]
          )

          expect(Exit.isSuccess(excluded.run.result) && excluded.run.result.value).toMatchObject({
            settled: true,
            unsettled: []
          })
          expect(excluded.approvals).toHaveLength(1)

          for (const answer of [inSaml, unmet]) {
            const agreed = yield* building(
              {
                outputs: { 'implemented/criteria': { criteria: [answer] } },
                children: { 'rallied/reviewed/review': waiving(unmet.criterion) }
              },
              [answer]
            )

            expect(Exit.isSuccess(agreed.run.result) && agreed.run.result.value).toMatchObject({
              settled: true,
              unsettled: [],
              scope: { criteria: [{ criterion: unmet.criterion, status: 'out_of_scope', item: 'SAML' }] }
            })
            expect(agreed.approvals).toHaveLength(1)
          }

          const elsewhere = yield* building(
            {
              input: { taskId: 'task-1', land: false, taskOutOfScope, maxRounds: 1 },
              children: { 'rallied/reviewed/review': review([], [], { met: false, unmet: ['Prints totals'] }) }
            },
            [inSaml]
          )

          const unsettled = Exit.isSuccess(elsewhere.run.result) ? changed(elsewhere.run.result.value).unsettled : []

          // Review judged another part, not this criterion, so the implementer's mark alone does not settle it.
          expect(unsettled.join('\n')).toContain('Prints totals')
          expect(unsettled).toContain(unmetLine)
          expect(elsewhere.approvals).toEqual([])
        })
      ))
  })

  it('lists minor findings under Left for later without spending a round on them', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([merged('minor', 'src/cache.ts', 3, 'Name the constant')]) },
          activities
        })

        expect(Exit.isSuccess(run.result) && changed(run.result.value).rounds).toBe(1)
        expect(opened[0]?.body).toContain('## Left for later\n\n- src/cache.ts:3: Name the constant')
      })
    ))

  it('lands the ChangeRequest with Conductor when not told otherwise', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()
        const landed = { status: 'merged' as const, reason: 'Merged at m1', fixRounds: 0, replies: 0 }
        const { land: _, ...unsaid } = words

        const run = yield* testLoop(build, {
          context: buildContext,
          input: unsaid,
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]), 'landed/land': landed },
          activities
        })

        expect(Exit.isSuccess(run.result) && changed(run.result.value).landed).toEqual(landed)
        expect(run.childLaunches.find(child => child.step === 'landed/land')).toMatchObject({ loop: 'conductor' })
      })
    ))

  describe('whose Conductor Kitman cannot find', () => {
    const notPublished = {
      code: 'loop_not_published',
      reason: 'Loop "conductor" is not published. Install or deploy a Kit that has it to start it'
    }

    const { land: _, ...unsaid } = words

    const landing = (script: Pick<TestLoopScript, 'answers' | 'fullAuto' | 'refusedChildren'>, landed?: Schema.Json) =>
      testLoop(build, {
        context: buildContext,
        input: unsaid,
        outputs: { ...synced, 'implemented/implement': implemented },
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: {
          'rallied/reviewed/review': review([]),
          ...(landed === undefined ? undefined : { 'landed/relanded/land': landed })
        },
        activities: host().activities,
        ...script
      })

    it('asks what to do, and lands the ChangeRequest once a Kit that has it is published', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const landed = { status: 'merged' as const, reason: 'Merged at m1', fixRounds: 0, replies: 0 }

          const run = yield* landing(
            {
              answers: { 'landed/relanded/unpublished': 'try_again' },
              refusedChildren: { 'landed/land': notPublished }
            },
            landed
          )

          expect(run.questions.map(question => question.step)).toEqual(['landed/relanded/unpublished'])
          expect(run.questions[0]?.prompt).toContain(notPublished.reason)
          expect(Exit.isSuccess(run.result) && changed(run.result.value).landed).toEqual(landed)
        })
      ))

    it('asks again while it is still missing, and ends with the merge left to the person who takes it over', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* landing({
            answers: { 'landed/relanded/unpublished': 'try_again', 'landed/relanded#2/unpublished': 'taken_over' },
            refusedChildren: { 'landed/land': notPublished, 'landed/relanded/land': notPublished }
          })

          // Kitman reads the Run as partial from the Output's own `unsettled`, as no Conductor ran to report one.
          expect(Exit.isSuccess(run.result) && changed(run.result.value)).toMatchObject({
            unsettled: [expect.stringContaining('is open for a person to merge')],
            landed: { status: 'needs_you', notStarted: notPublished.reason }
          })
        })
      ))

    it('leaves what a Conductor that ran reports to its own Run', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const landed = { status: 'needs_you', reason: 'Conflicts', fixRounds: 0, replies: 0, unsettled: ['src/a.ts'] }

          const run = yield* landing(
            {
              answers: { 'landed/relanded/unpublished': 'try_again' },
              refusedChildren: { 'landed/land': notPublished }
            },
            landed
          )

          expect(Exit.isSuccess(run.result) && changed(run.result.value)).toMatchObject({ unsettled: [], landed })
        })
      ))

    it('waits for the PM or a person to answer, in an unattended full-auto Run too', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const refusedChildren = { 'landed/land': notPublished }

          for (const fullAuto of [false, true]) {
            const waiting = yield* stillWaiting(landing({ refusedChildren, fullAuto }))

            expect(waiting).toBe(true)
          }

          const answered = yield* landing({
            refusedChildren,
            fullAuto: true,
            answers: { 'landed/relanded/unpublished': 'taken_over' }
          })

          expect(answered.questions).toMatchObject([
            { step: 'landed/relanded/unpublished', decision: { unanswered: { waits: true } } }
          ])
        }).pipe(Effect.provide(TestClock.layer()))
      ))

    it('fails as before when Kitman refuses Conductor for another reason', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* landing({
            refusedChildren: { 'landed/land': { code: 'task_branch_busy', reason: 'Another Run works the branch' } }
          })

          expect(Exit.isFailure(run.result)).toBe(true)
          expect(run.questions).toEqual([])
        })
      ))
  })

  it('does not land a ChangeRequest whose last Review is blocking, and leaves its findings unsettled', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()
        const { land: _, ...unsaid } = words

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...unsaid, maxRounds: 1 },
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: {
            'rallied/reviewed/review': review([merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')])
          },
          answers: { 'standing/unsettled': 'taken_over' },
          activities
        })

        const built = Exit.isSuccess(run.result) ? changed(run.result.value) : undefined

        expect(run.steps.map(step => step.name)).toContain('standing/unsettled')
        expect(run.questions.find(question => question.step === 'standing/unsettled')?.prompt).toContain(
          'these still stand: Unresolved blocker at src/cache.ts:40: The key ignores the locale.'
        )
        expect(built).toMatchObject({ settled: false })
        expect(built?.unsettled.join(' ')).toContain('src/cache.ts:40')
        expect(built).not.toHaveProperty('landed')
        expect(run.childLaunches.map(child => child.step)).not.toContain('landed/land')

        // Nobody answers an unattended Run's question by default, so it waits for a person rather than finishing.
        const waiting = yield* stillWaiting(
          testLoop(build, {
            context: buildContext,
            input: { ...unsaid, maxRounds: 1 },
            outputs: { ...synced, 'implemented/implement': implemented },
            verifications: { 'rallied/reviewed/verify': passing('r1') },
            children: {
              'rallied/reviewed/review': review([merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')])
            },
            activities: host().activities
          })
        )

        expect(waiting).toBe(true)

        // A Build told not to land, as Plan's are, leaves its findings to its caller and asks nobody.
        const unlanded = yield* testLoop(build, {
          context: buildContext,
          input: { ...unsaid, maxRounds: 1, land: false },
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: {
            'rallied/reviewed/review': review([merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')])
          },
          activities
        })

        expect(Exit.isSuccess(unlanded.result)).toBe(true)
        expect(unlanded.steps.map(step => step.name)).not.toContain('standing/unsettled')
      })
    ))

  describe('in an unattended full-auto Run whose findings still stand', () => {
    const { land: _, ...unsaid } = words
    const blocked = review([merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')])
    const standing = 'Unresolved blocker at src/cache.ts:40: The key ignores the locale'

    const rebuilt = (unsettled: readonly string[]) => ({
      changeRequest: { id: 'cr-1', number: '7', url: 'https://code.example/acme/app/pull/7' },
      revision: 'r2',
      tree: 'tree-r2',
      settled: unsettled.length === 0,
      unsettled,
      rounds: 1,
      stopped: unsettled.length === 0 ? 'settled' : 'round_cap',
      criteria: [],
      next: { changeRequestId: 'cr-1' }
    })

    const fullAuto = (
      children: NonNullable<TestLoopScript['children']>,
      input: { readonly maxRebuilds?: number; readonly taskId?: string } = {}
    ) => {
      const { activities, written, noted } = host()

      return Effect.map(
        testLoop(build, {
          context: buildContext,
          input: { ...unsaid, maxRounds: 1, ...input },
          outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [] } },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': blocked, ...children },
          fullAuto: true,
          activities
        }),
        run => ({ run, written, noted })
      )
    }

    it('builds once more on the same ChangeRequest, carrying each standing finding as a constraint, then lands it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const landed = { status: 'merged' as const, reason: 'Merged at m1', fixRounds: 0, replies: 0 }
          const { run } = yield* fullAuto({ 'standing/rebuild': rebuilt([]), 'landed/land': landed })

          expect(run.childLaunches.find(child => child.step === 'standing/rebuild')).toMatchObject({
            loop: 'build',
            // Its first review reviews the fix, so a new major beside it does not block.
            input: {
              changeRequestId: 'cr-1',
              land: false,
              words: unsaid.words,
              maxRounds: 1,
              reviewed: 'r1',
              earlier: [{ id: 'src/cache.ts:40' }]
            },
            constraints: [expect.stringContaining(standing)]
          })
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            settled: true,
            unsettled: [],
            revision: 'r2',
            landed
          })
        })
      ))

    it('ends as nothing to do, landing nothing, when its rebuild leaves the branch at its target', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* fullAuto({
            'standing/rebuild': {
              status: 'nothing_to_do',
              summary: 'The change already reached the target',
              claims: [],
              criteria: [],
              revision: targetHead,
              tree: `tree-${targetHead}`
            }
          })

          expect(run.result).toEqual(
            Exit.succeed({
              status: 'nothing_to_do',
              summary: 'The change already reached the target',
              claims: [],
              criteria: [],
              revision: targetHead,
              tree: `tree-${targetHead}`,
              changeRequest: { id: 'cr-1', number: '7', url: 'https://code.example/acme/app/pull/7' }
            })
          )
          expect(run.visits.at(-1)).toMatchObject({ name: 'standing', outcome: 'RebuildUnchanged' })
          expect(run.childLaunches.map(child => child.step)).not.toContain('landed/land')
        })
      ))

    it('shows each rebuild as a visit of its own, with the Child Run it called and how it ended', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const script = {
            context: buildContext,
            input: { ...unsaid, maxRounds: 1, maxRebuilds: 2 },
            outputs: { ...synced, 'implemented/implement': implemented },
            verifications: { 'rallied/reviewed/verify': passing('r1') },
            children: {
              'rallied/reviewed/review': blocked,
              'standing/rebuild': rebuilt(['Unresolved major at src/cache.ts:52: The fallback skips the locale']),
              'standing#2/rebuild': rebuilt([]),
              'landed/land': { status: 'merged', reason: 'Merged at m1', fixRounds: 0, replies: 0 }
            },
            fullAuto: true,
            activities: host().activities
          }

          const run = yield* testLoop(build, script)

          expect(run.visits.map(visit => [visit.name, visit.outcome])).toEqual([
            ['reproduced', 'NotNeeded'],
            ['implemented', 'Implemented'],
            ['rallied/reviewed', 'Reviewed'],
            ['rallied', 'RoundCap'],
            ['opened', 'Opened'],
            ['standing', 'Rebuilt'],
            ['standing#2', 'Rebuilt'],
            ['landed', 'succeeded']
          ])
          expect(run.childLaunches.map(child => [child.step, child.loop])).toEqual([
            ['rallied/reviewed/review', 'review'],
            ['standing/rebuild', 'build'],
            ['standing#2/rebuild', 'build'],
            ['landed/land', 'conductor']
          ])

          const resumed = yield* testLoop(build, { ...script, journal: run.journal })

          expect(resumed.result).toEqual(run.result)
          expect(resumed.activities).toEqual([])
        })
      ))

    it("hands a rebuild the last review's scope, whose unmet items its first review judges again", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const landed = { status: 'merged' as const, reason: 'Merged at m1', fixRounds: 0, replies: 0 }
          const unmet = { met: false, unmet: ['Users can pick a locale'] }
          const still = { met: false, unmet: ['Users can clear the locale'] }

          const { run } = yield* fullAuto(
            {
              'rallied/reviewed/review': review([], [], unmet),
              'standing/rebuild': {
                ...rebuilt(['Review found the scope unmet: Users can clear the locale']),
                scope: still
              },
              'standing#2/rebuild': rebuilt([]),
              'landed/land': landed
            },
            { maxRebuilds: 2 }
          )

          expect(run.childLaunches.find(child => child.step === 'standing/rebuild')?.input).toMatchObject({
            scope: unmet
          })
          expect(run.childLaunches.find(child => child.step === 'standing#2/rebuild')?.input).toMatchObject({
            scope: still
          })
        })
      ))

    it('lands when a later rebuild settles what an earlier one left standing', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const landed = { status: 'merged' as const, reason: 'Merged at m1', fixRounds: 0, replies: 0 }
          const later = 'Unresolved major at src/cache.ts:52: The fallback skips the locale'
          const fallback = merged('major', 'src/cache.ts', 52, 'The fallback skips the locale')

          const { run } = yield* fullAuto(
            {
              'standing/rebuild': { ...rebuilt([later]), findings: [fallback] },
              'standing#2/rebuild': rebuilt([]),
              'landed/land': landed
            },
            { maxRebuilds: 2 }
          )

          expect(run.childLaunches.find(child => child.step === 'standing#2/rebuild')).toMatchObject({
            input: { reviewed: 'r2', earlier: [{ id: 'src/cache.ts:52' }] },
            constraints: [expect.stringContaining(later)]
          })
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [], landed })
        })
      ))

    it('gives the rebuild and the landing the Task, repository, Outcome and delivery target it was given', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const notRun = ['test skipped 1 new test on the tree tree-r2, so verify never ran it']

          const run = yield* testLoop(build, {
            context: buildContext,
            input: {
              ...unsaid,
              maxRounds: 1,
              taskId: 'task-1',
              repoBindingId: 'repo-1',
              deliversTo: { target: 'default_branch', layer: 'run' }
            },
            outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [] } },
            verifications: { 'rallied/reviewed/verify': passing('r1') },
            children: {
              'rallied/reviewed/review': blocked,
              'standing/rebuild': { ...rebuilt([]), notRun },
              'landed/land': { status: 'merged', reason: 'Merged at m1', fixRounds: 0, replies: 0 }
            },
            fullAuto: true,
            activities: host().activities
          })

          const inputOf = (step: string) => run.childLaunches.find(child => child.step === step)?.input

          expect(inputOf('standing/rebuild')).toMatchObject({
            taskId: 'task-1',
            repoBindingId: 'repo-1',
            outcome: 'feature',
            deliveryTarget: 'default_branch'
          })
          expect(inputOf('landed/land')).toEqual({
            changeRequestId: 'cr-1',
            changeRequestNumber: '7',
            builtHead: 'r2',
            notRun,
            taskId: 'task-1',
            deliveryTarget: 'default_branch'
          })
        })
      ))

    it('journals what stands once for a rebuild, so long findings before and after it fit its entry', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const long = Array.from({ length: 25 }, (_entry, line) =>
            merged('blocker', 'src/cache.ts', line + 1, 'x'.repeat(2600))
          )

          const { run } = yield* fullAuto(
            {
              'rallied/reviewed/review': review(long),
              'standing/rebuild': {
                ...rebuilt(long.map(entry => `Unresolved blocker at ${entry.id}: ${entry.detail}`)),
                findings: long
              },
              'standing#2/rebuild': rebuilt([]),
              'landed/land': { status: 'merged', reason: 'Merged at m1', fixRounds: 0, replies: 0 }
            },
            { maxRebuilds: 2 }
          )

          const visits = run.visits.filter(visit => visit.step === 'standing')

          expect(visits.map(visit => visit.payload)).toEqual([
            expect.objectContaining({ unsettled: null, findings: null }),
            expect.objectContaining({ unsettled: null, findings: null })
          ])
          // The rebuild's own Output is over 130 KiB of it; an entry holds 256.
          expect(JSON.stringify(visits[0]).length).toBeLessThan(140 * 1024)
          expect(run.childLaunches.find(child => child.step === 'standing#2/rebuild')).toMatchObject({
            input: { earlier: long },
            constraints: long.map(entry => expect.stringContaining(entry.detail))
          })
          expect(Exit.isSuccess(run.result) && changed(run.result.value).settled).toBe(true)
        })
      ))

    it('fails, recording the findings that still stand as a blocker on the Task and moving it to Blocked, once the rebuilds reach the cap', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, written, noted } = yield* fullAuto(
            { 'standing/rebuild': rebuilt([standing]) },
            { taskId: 'task-1' }
          )

          expect(run.childLaunches.map(child => child.step)).not.toContain('standing#2/rebuild')
          expect(run.childLaunches.map(child => child.step)).not.toContain('landed/land')
          expect(run.steps).toContainEqual(
            expect.objectContaining({ name: 'standing#2/unsettled', status: 'succeeded' })
          )
          expect(Exit.isFailure(run.result) && JSON.stringify(run.result.cause)).toContain(standing)
          expect(Exit.isFailure(run.result) && JSON.stringify(run.result.cause)).toContain('BuildBlocked')
          expect(written.at(-1)).toMatchObject({ milestone: 'blocked' })
          expect(written.map(request => request.milestone)).not.toContain('failed')
          expect(noted).toEqual([{ kind: 'blocker', text: expect.stringContaining(`- ${standing}`) }])
        })
      ))

    it('takes a cap from its Input, and with none left fails at once without building again, with no Task to block', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, noted } = yield* fullAuto({}, { maxRebuilds: 0 })

          expect(run.childLaunches.map(child => child.step)).not.toContain('standing/rebuild')
          expect(Exit.isFailure(run.result) && JSON.stringify(run.result.cause)).toContain('BuildBlocked')
          expect(noted).toEqual([])
        })
      ))

    it('still asks a person who started the Run, and waits for them', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const waiting = yield* stillWaiting(
            testLoop(build, {
              context: buildContext,
              input: { ...unsaid, maxRounds: 1 },
              outputs: { ...synced, 'implemented/implement': implemented },
              verifications: { 'rallied/reviewed/verify': passing('r1') },
              children: { 'rallied/reviewed/review': blocked },
              fullAuto: true,
              attended: true,
              activities: host().activities
            })
          )

          expect(waiting).toBe(true)
        })
      ))
  })

  it('verifies the base of a refactor before it implements, and journals none of what its checks printed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, outcome: 'refactor' },
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: {
            'reproduced/verify': verified('r0', [{ ...check('test', 'passed'), outputTail: '412 pass' }]),
            'rallied/reviewed/verify': passing('r1')
          },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        expect(run.steps.map(step => step.name).slice(0, 5)).toEqual([
          'write-back:started',
          'criteria:start',
          'surfaces',
          'reproduced/verify',
          'implemented/implement'
        ])
        expect(run.visits[0]).toMatchObject({ name: 'reproduced', outcome: 'BaseVerified' })
        expect(JSON.stringify(run.visits[0])).not.toContain('412 pass')
        expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, unsettled: [] })
      })
    ))

  it("runs a fork's Layer in place of `reproduced` for every Outcome, and steers the implementer by what it proves", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const asked: unknown[] = []

        const fork = defineLoop({
          ...kit.loops.build,
          provide: kit.steps.reproduced.layer(({ outcome }) => {
            asked.push(outcome)

            return Effect.succeed(new kit.BaseVerified({ base: passing('r0') }))
          })
        })

        const { land: _, ...unsaid } = words

        for (const outcome of ['feature', 'bug', 'refactor'] as const) {
          const run = yield* testLoop(fork, {
            context: buildContext,
            input: { ...unsaid, outcome },
            outputs: { ...synced, 'implemented/implement': implemented },
            verifications: { 'rallied/reviewed/verify': passing('r1') },
            children: {
              'rallied/reviewed/review': review([]),
              'landed/land': { status: 'merged', reason: 'Merged at m1', fixRounds: 0, replies: 0 }
            },
            fullAuto: true,
            activities: host().activities
          })

          expect(run.visits[0]).toMatchObject({ name: 'reproduced', outcome: 'BaseVerified' })
        }

        expect(asked).toEqual(['feature', 'bug', 'refactor'])
      })
    ))

  describe('in a fork that replaces `implemented` with a Layer', () => {
    const careful = agent('implementer')

    const unmet = { criterion: 'Works offline', status: 'not_met', detail: 'no service worker yet' } as const

    const Change = Schema.Struct(Struct.pick(kit.Implemented.fields, ['title', 'summary', 'claims', 'criteria']))

    const fork = defineLoop({
      ...kit.loops.build,
      provide: kit.steps.implemented.layer(() =>
        careful('careful', { prompt: 'Build it carefully.', output: Change }).pipe(
          Effect.map(change => new kit.Implemented(change))
        )
      )
    })

    const change = { title: 'Cache sessions', summary: 'With care', claims: ['Took care'], criteria: [] }

    const { land: _, ...unsaid } = words

    const script = {
      context: buildContext,
      input: unsaid,
      outputs: { ...synced, 'implemented/careful': change },
      verifications: { 'rallied/reviewed/verify': passing('r1') },
      children: {
        'rallied/reviewed/review': review([]),
        'landed/land': { status: 'merged', reason: 'Merged at m1', fixRounds: 0, replies: 0 }
      }
    }

    it('keeps the rally and the landing', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { opened, activities } = host()
          const run = yield* testLoop(fork, { ...script, activities })

          expect(run.steps.map(step => step.name)).toEqual([
            'write-back:started',
            'criteria:start',
            'surfaces',
            'implemented/careful',
            'rallied/reviewed/sync',
            'rallied/reviewed/verify',
            'rallied/reviewed/review',
            'opened/change-request',
            'opened/write-back',
            'opened/approve',
            'landed/land'
          ])
          expect(run.childLaunches[0]?.input).toMatchObject({ claims: ['Took care'] })
          expect(opened[0]?.title).toBe('Cache sessions')
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            settled: true,
            landed: { status: 'merged' }
          })
        })
      ))

    it("asks its agent again when a claim is over the Step's limit", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* testLoop(fork, {
            ...script,
            outputs: { ...script.outputs, 'implemented/careful': { ...change, claims: ['x'.repeat(401)] } },
            sentBack: { 'implemented/careful': [change] },
            activities: host().activities
          })

          expect(run.agentLaunches.filter(launch => launch.step === 'implemented/careful')).toHaveLength(2)
          expect(Exit.isSuccess(run.result)).toBe(true)
        })
      ))

    it('keeps the gate, which lands nothing its evidence leaves unsettled', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* testLoop(fork, {
            ...script,
            outputs: { ...script.outputs, 'implemented/careful': { ...change, criteria: [unmet] } },
            children: {
              ...script.children,
              'rallied/reviewed/review': review([], [], { met: false, unmet: ['Locales'] })
            },
            input: { ...unsaid, maxRounds: 1 },
            answers: { 'standing/unsettled': 'taken_over' },
            activities: host().activities
          })

          expect(Exit.isSuccess(run.result) && changed(run.result.value).unsettled).toEqual(
            expect.arrayContaining([
              'Review found the scope unmet: Locales',
              'Criterion not met: Works offline (no service worker yet)'
            ])
          )
          expect(run.visits.at(-1)).toMatchObject({ name: 'standing', outcome: 'TakenOver' })
          expect(run.childLaunches.map(child => child.step)).not.toContain('landed/land')
        })
      ))
  })

  describe('when its Review rounds are or are not converging', () => {
    const { land: _, ...unsaid } = words
    const landed = { status: 'merged' as const, reason: 'Merged at m1', fixRounds: 0, replies: 0 }

    const raised = (round: number, count: number, seats: readonly string[] = ['code-review']) =>
      Array.from({ length: count }, (__, line) => ({
        ...merged(line % 2 === 0 ? 'blocker' : 'major', `src/round-${round}.ts`, line + 1, 'Broken'),
        seats
      }))

    const rebuilt = (
      blockingCounts: readonly number[] | undefined,
      unsettled: readonly string[] = ['Still broken']
    ) => ({
      changeRequest: { id: 'cr-1', number: '7', url: 'https://code.example/acme/app/pull/7' },
      revision: 'r9',
      tree: 'tree-r9',
      settled: unsettled.length === 0,
      unsettled,
      rounds: blockingCounts?.length ?? 1,
      stopped: unsettled.length === 0 ? 'settled' : 'round_cap',
      criteria: [],
      ...(blockingCounts === undefined ? undefined : { blockingCounts }),
      next: { changeRequestId: 'cr-1' }
    })

    const buildWith = (
      rounds: readonly ReturnType<typeof review>[],
      script: Partial<TestLoopScript> = {},
      input: { readonly maxRebuilds?: number; readonly taskId?: string; readonly land?: boolean } = {}
    ) => {
      const { activities, noted, written } = host()
      const numbered = rounds.map((round, index) => [index + 1, round] as const)
      const visit = (step: string, round: number) => `rallied/${step}${round === 1 ? '' : `#${round}`}`

      return Effect.map(
        testLoop(build, {
          context: buildContext,
          input: { ...unsaid, maxRounds: rounds.length, ...input },
          activities,
          ...script,
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, criteria: [] },
            ...Object.fromEntries(numbered.map(([round]) => [`${visit('fixed', round)}/fix`, fixed()]))
          },
          verifications: Object.fromEntries(
            numbered.map(([round]) => [`${visit('reviewed', round)}/verify`, passing(`r${round}`)])
          ),
          children: {
            ...Object.fromEntries(
              numbered.map(([round, reviewed]) => [`${visit('reviewed', round)}/review`, reviewed])
            ),
            'standing/rebuild': rebuilt(undefined, []),
            'landed/land': landed,
            ...script.children
          }
        }),
        run => ({ run, noted, written })
      )
    }

    const counting = (counts: readonly number[]) => counts.map((count, index) => review(raised(index + 1, count)))

    const questionOf = (
      run: { readonly questions: readonly { readonly step: string; readonly prompt: string }[] },
      step = 'standing/unsettled'
    ) => run.questions.find(question => question.step === step)?.prompt

    const launched = (run: { readonly childLaunches: readonly { readonly step: string }[] }) =>
      run.childLaunches.map(child => child.step)

    for (const [counts, stated] of [
      [[6, 9, 10], 'rose from 9 to 10 in the last Review round (6, 9, 10)'],
      [[4, 4, 4], 'stayed level at 4 in the last Review round (4, 4, 4)'],
      [[3, 3], 'stayed level at 3 in the last Review round (3, 3)'],
      [[0, 1], 'rose from 0 to 1 in the last Review round (0, 1)']
    ] as const)
      it(`refuses a Rebuild after counts of ${counts.join(', ')}, and ends Mark blocked in unattended full auto`, () =>
        Effect.runPromise(
          Effect.gen(function* () {
            // A quality finding keeps a round with none of the code-review seat's from settling.
            const rounds = counts.map((count, index) =>
              review([...raised(index + 1, count), ...raised((index + 1) * 10, count === 0 ? 1 : 0, ['quality'])])
            )

            const { run, noted, written } = yield* buildWith(rounds, { fullAuto: true }, { taskId: 'task-1' })

            expect(questionOf(run)).toContain(stated)
            expect(launched(run)).not.toContain('standing/rebuild')
            expect(launched(run)).not.toContain('landed/land')
            expect(Exit.isFailure(run.result) && JSON.stringify(run.result.cause)).toContain('BuildBlocked')
            expect(noted).toEqual([{ kind: 'blocker', text: expect.stringContaining(stated) }])
            expect(written.at(-1)).toMatchObject({ milestone: 'blocked' })
          })
        ))

    for (const counts of [[12, 6, 1], [2, 2], [10]])
      it(`builds again after counts of ${counts.join(', ')} in unattended full auto`, () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { run } = yield* buildWith(counting(counts), { fullAuto: true })

            expect(questionOf(run)).not.toContain('Review round')
            expect(launched(run)).toContain('standing/rebuild')
            expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, landed })
          })
        ))

    it('still ends Mark blocked after converging counts once maxRebuilds is spent', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* buildWith(counting([12, 6, 1]), { fullAuto: true }, { maxRebuilds: 0 })

          expect(launched(run)).not.toContain('standing/rebuild')
          expect(Exit.isFailure(run.result) && JSON.stringify(run.result.cause)).toContain('BuildBlocked')
        })
      ))

    it('does not take Build again from a person when refused, and takes it when allowed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const answers = { 'standing/unsettled': 'build_again' }
          const refused = yield* Effect.exit(buildWith(counting([6, 9, 10]), { answers }))

          // The refused answer's error lists what the Question offered.
          expect(Exit.isFailure(refused) && String(Cause.squash(refused.cause))).toContain('taken_over, mark_blocked')

          const { run: allowed } = yield* buildWith(counting([12, 6, 1]), { answers })

          expect(launched(allowed)).toContain('standing/rebuild')
        })
      ))

    for (const [counts, stated] of [
      [[6, 9, 10], 'rose from 9 to 10'],
      [[4, 4, 4], 'stayed level at 4']
    ] as const)
      it(`refuses another Rebuild when a Rebuild ends with counts of ${counts.join(', ')}, with rebuilds left`, () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { run } = yield* buildWith(
              counting([12, 6, 1]),
              { fullAuto: true, children: { 'standing/rebuild': rebuilt(counts) } },
              { maxRebuilds: 2 }
            )

            expect(questionOf(run, 'standing#2/unsettled')).toContain(stated)
            expect(launched(run)).not.toContain('standing#2/rebuild')
            expect(Exit.isFailure(run.result) && JSON.stringify(run.result.cause)).toContain('BuildBlocked')
          })
        ))

    it("judges a Rebuild by its own rounds, not its parent's", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          // A first round of 5 would be a rise on the parent's 1 if their rounds were joined.
          const { run } = yield* buildWith(
            counting([12, 6, 1]),
            { fullAuto: true, children: { 'standing/rebuild': rebuilt([5]), 'standing#2/rebuild': rebuilt([1], []) } },
            { maxRebuilds: 2 }
          )

          expect(launched(run)).toContain('standing#2/rebuild')
          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, landed })
        })
      ))

    it('gives the counts of its rounds in its Output, which the Build that called it as a Rebuild judges', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* buildWith(counting([6, 9, 10]), {}, { land: false })

          expect(Exit.isSuccess(run.result) && changed(run.result.value).blockingCounts).toEqual([6, 9, 10])
        })
      ))

    it('counts only what the code-review seat itself raised as a blocker or major, and what it found unmet', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const shared = { ...merged('major', 'src/shared.ts', 1, 'Broken'), seats: ['code-review', 'quality'] }

          const { run } = yield* buildWith(
            [
              review([
                ...raised(1, 2),
                ...raised(2, 5, ['quality']),
                merged('minor', 'src/minor.ts', 1, 'Nit'),
                { ...shared, blockingSeats: ['quality'] }
              ]),
              review([shared], [], { met: false, unmet: ['Users can pick a locale'] })
            ],
            {},
            { land: false }
          )

          expect(Exit.isSuccess(run.result) && changed(run.result.value).blockingCounts).toEqual([2, 2])
        })
      ))

    it('counts a dispute that stands, and not a finding whose rebuttal was accepted', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { activities } = host()
          const [first, second] = raised(1, 2)

          if (first === undefined || second === undefined) throw new Error('raised gave fewer than it was asked for')

          const run = yield* testLoop(build, {
            context: buildContext,
            input: { ...words, maxRounds: 3 },
            outputs: {
              ...synced,
              'implemented/implement': implemented,
              'rallied/fixed/fix': fixed([first, second].map(({ id }) => ({ findingId: id, reason: 'Generated' })))
            },
            verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
            children: {
              'rallied/reviewed/review': review([first, second]),
              'rallied/reviewed#2/review': review(
                [first, second],
                [
                  { findingId: first.id, accepted: true },
                  { findingId: second.id, accepted: false }
                ]
              )
            },
            activities
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            stopped: 'dispute_stands',
            blockingCounts: [2, 1]
          })
        })
      ))
  })

  it('lands the ChangeRequest with Conductor when told to, on the Task and base branch', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()
        const landed = { status: 'merged' as const, reason: 'Merged at m1', fixRounds: 0, replies: 0 }

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, land: true, branch: 'main' },
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]), 'landed/land': landed },
          activities
        })

        expect(Exit.isSuccess(run.result) && changed(run.result.value).landed).toEqual(landed)
        expect(run.childLaunches.find(child => child.step === 'landed/land')).toMatchObject({
          loop: 'conductor',
          input: { branch: 'main' }
        })
      })
    ))

  it("fixes forward on a named ChangeRequest's branch and reports in one comment, leaving its description alone", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, written, activities } = host()
        const comments: { readonly changeRequestId: string; readonly body: string; readonly summary?: string }[] = []
        const theirs = { id: 'cr-9', number: '9', url: 'https://code.example/acme/app/pull/9' }

        const run = yield* testLoop(build, {
          context: {
            continuing: {
              changeRequestId: 'cr-9',
              number: '9',
              url: theirs.url,
              branch: 'fix/theirs',
              targetBranch: 'main'
            }
          },
          input: {
            ...words,
            changeRequestId: 'cr-9'
          },
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities: { ...activities, comment: { run: request => Effect.sync(() => void comments.push(request)) } }
        })

        expect(Exit.isSuccess(run.result) && changed(run.result.value).changeRequest).toEqual(theirs)
        expect(opened).toEqual([])
        expect(comments).toMatchObject([{ changeRequestId: 'cr-9', summary: 'kitman-build' }])
        expect(written.map(entry => entry.milestone)).not.toContain('change_request_opened')
        expect(run.agentLaunches.find(launch => launch.step === 'rallied/reviewed/sync')?.mergeTarget).toBe('main')
        // Kitman gives the Review a Task's Out of scope list only if this ChangeRequest delivers that Task.
        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
          base: targetHead,
          deliveredBy: 'cr-9'
        })
      })
    ))

  it("reviews a retried Build against its ChangeRequest's target, not the branch the earlier Run pushed to", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const branch = 'kitman/KIT-7/run-1'
        const pushed = 'b'.repeat(40)

        // As the Retry offer admits it: its Input carries the earlier Run's branch and head, and the ChangeRequest.
        const run = yield* testLoop(build, {
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://code.example/acme/app/pull/7',
              branch,
              targetBranch: 'main',
              revision: pushed,
              lastRunId: 'run-1',
              lastRunStatus: 'completed'
            }
          },
          input: {
            taskId: 'task-1',
            outcome: 'feature',
            land: false,
            branch,
            revision: pushed
          },
          outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [] } },
          verifications: { 'rallied/reviewed/verify': passing(pushed) },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        expect(run.agentLaunches.find(launch => launch.step === 'rallied/reviewed/sync')?.mergeTarget).toBe('main')

        const reviewed = run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input

        expect(reviewed).toMatchObject({ base: targetHead, head: pushed })
        expect(Exit.isSuccess(run.result)).toBe(true)

        // The Review it starts resolves that base to the target's commit, not the pushed head, so there is a diff to read.
        const seats = {
          'seated[code-review]/review': { summary: 'Fine.', findings: [] },
          'seated[quality]/review': { summary: 'Fine.', findings: [] }
        }

        const reviewedRun = yield* testLoop(reviewLoop, {
          input: reviewed ?? {},
          commits: { [`origin/${branch}`]: pushed },
          outputs: seats
        })

        expect(Exit.isSuccess(reviewedRun.result)).toBe(true)

        for (const launch of reviewedRun.agentLaunches)
          expect(launch.prompt).toContain(`\`git diff ${targetHead}...${pushed}\``)

        // The base a retry used to be given names the head itself, and the Review refuses that empty diff.
        const ownBranch = yield* testLoop(reviewLoop, {
          input: { base: `origin/${branch}`, head: pushed },
          commits: { [`origin/${branch}`]: pushed },
          outputs: seats
        })

        expect(Exit.isFailure(ownBranch.result) && String(ownBranch.result.cause)).toContain('the diff is empty')
        expect(ownBranch.agentLaunches).toEqual([])
      })
    ))

  it('fails before any review when the base sync reports no target commit to pin the base to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, branch: 'main' },
          outputs: {
            ...synced,
            'implemented/implement': implemented,
            'rallied/reviewed/sync': { status: 'up_to_date' }
          },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        expect(Exit.isFailure(run.result) && String(run.result.cause)).toContain(
          'did not report which commit of main it merged'
        )
        expect(run.childLaunches).toEqual([])
      })
    ))

  it("reviews from the target branch when it starts at a handed revision, so an Errand's own change is reviewed", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: { ...words, branch: 'main', revision: 'errand-head' },
          outputs: { ...synced, 'implemented/implement': implemented },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]) },
          activities: host().activities
        })

        expect(run.agentLaunches.find(launch => launch.step === 'rallied/reviewed/sync')?.mergeTarget).toBe('main')
        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
          base: targetHead
        })
      })
    ))

  it('hands performance work to Hillclimb, which can measure it, instead of building what it can never settle', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, { context: buildContext, input: { ...words, outcome: 'performance' } })

        expect(Exit.isFailure(run.result) && String(run.result.cause)).toContain('start Hillclimb')
        expect(run.agentLaunches).toEqual([])
      })
    ))

  describe('of an Investigation Task (KIT-1443)', () => {
    const asksForChange = { deliverable: 'repository_change', reason: 'It asks for a note in docs' }
    const conclusion = { text: 'The cache key ignores the locale', sources: ['src/cache.ts:40'] }
    const note = { ...implemented, title: 'Note why sessions mix locales', criteria: [] }
    const landed = { status: 'merged' as const, reason: 'Merged at m1', fixRounds: 0, replies: 0 }
    const investigation = { taskId: 'task-1', outcome: 'investigation' }

    const investigating = (script: Partial<Parameters<typeof testLoop>[1]>) => {
      const recorded = host()

      return Effect.map(
        testLoop(build, {
          context: buildContext,
          input: investigation,
          verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
          children: {
            'rallied/reviewed/review': review([]),
            'rallied/reviewed#2/review': review([]),
            'landed/land': landed
          },
          activities: recorded.activities,
          ...script,
          outputs: { ...synced, 'deliverable/read': asksForChange, ...script.outputs }
        }),
        run => ({ ...recorded, run })
      )
    }

    it('goes from start to landing, recording the conclusion with its sources', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, opened, approvals } = yield* investigating({
            outputs: { 'implemented/implement': { ...note, conclusion } }
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            settled: true,
            unsettled: [],
            conclusion,
            landed
          })
          expect(opened[0]?.body).toContain(
            '## Conclusion\n\nThe cache key ignores the locale\n\nSources:\n\n- src/cache.ts:40'
          )
          expect(approvals).toHaveLength(1)
          expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
            claims: expect.arrayContaining([
              'Conclusion: The cache key ignores the locale',
              'Source of the conclusion: src/cache.ts:40'
            ])
          })
        })
      ))

    it('refuses one that only asks a question after one read of it, naming Research, before any other Step', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, written } = yield* investigating({
            outputs: { 'deliverable/read': { deliverable: 'answer', reason: 'It asks why sessions mix locales' } }
          })

          expect(Exit.isFailure(run.result) && String(run.result.cause)).toContain('start Research')
          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['deliverable/read'])
          expect(run.verifyLaunches).toEqual([])
          expect(run.childLaunches).toEqual([])
          expect(written.map(({ milestone }) => milestone)).toEqual(['failed'])
        })
      ))

    it('takes no answer about the deliverable but the two it can act on', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* investigating({
            outputs: { 'deliverable/read': { deliverable: 'probably a note', reason: 'It says note' } }
          })

          expect(Exit.isFailure(run.result)).toBe(true)
          expect(run.agentLaunches.every(launch => launch.step.startsWith('deliverable/'))).toBe(true)
        })
      ))

    it('reads no Task of another Outcome, nor one whose ChangeRequest is already open', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const feature = yield* investigating({
            input: { taskId: 'task-1', outcome: 'feature' },
            outputs: { 'implemented/implement': note }
          })

          const continued = yield* investigating({
            context: {
              continuing: {
                changeRequestId: 'cr-1',
                number: '7',
                url: 'https://code.example/acme/app/pull/7',
                branch: 'kitman/task-1',
                targetBranch: 'main'
              }
            },
            outputs: { 'implemented/implement': { ...note, conclusion } }
          })

          expect(feature.run.agentLaunches[0]?.step).toBe('implemented/implement')
          expect(continued.run.agentLaunches.map(launch => launch.step)).toEqual([
            'sync',
            'implemented/implement',
            'rallied/reviewed/sync'
          ])

          for (const { run } of [feature, continued]) {
            expect(run.agentLaunches.map(launch => launch.step)).not.toContain('deliverable/read')
          }
        })
      ))

    it('asks for a conclusion left out once, before any review', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run } = yield* investigating({
            outputs: { 'implemented/implement': note, 'implemented/conclusion': { conclusion } }
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, conclusion, landed })
        })
      ))

    it('records the conclusion as a fix left it, and has that reviewed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const revised = { text: 'The cache key ignores the tenant', sources: ['src/cache.ts:44'] }

          const { run, opened } = yield* investigating({
            outputs: {
              'implemented/implement': { ...note, conclusion },
              'rallied/fixed/fix': { ...fixed(), conclusion: revised }
            },
            children: {
              'rallied/reviewed/review': review([merged('major', 'docs/note.md', 3, 'The locale is in the key')]),
              'rallied/reviewed#2/review': review([]),
              'landed/land': landed
            }
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: true, conclusion: revised })
          expect(opened[0]?.body).not.toContain(conclusion.text)

          const second = run.childLaunches.find(child => child.step === 'rallied/reviewed#2/review')

          expect(JSON.stringify(second?.input)).toContain('Conclusion: The cache key ignores the tenant')
          expect(JSON.stringify(second?.input)).not.toContain('Conclusion: The cache key ignores the locale')
        })
      ))

    it('does not land on its conclusion alone when a check fails, a review blocks or a new test never ran', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const input = { ...investigation, maxRounds: 1, land: false }
          const outputs = { 'implemented/implement': { ...note, conclusion } }

          const failing = yield* investigating({
            input,
            outputs,
            verifications: { 'rallied/reviewed/verify': verified('r1', [check('test', 'failed')]) }
          })

          const blocked = yield* investigating({
            input,
            outputs,
            children: {
              'rallied/reviewed/review': review([merged('blocker', 'docs/note.md', 3, 'The source says otherwise')])
            }
          })

          const skipped = yield* investigating({
            input,
            outputs,
            verifications: {
              'rallied/reviewed/verify': verified('r1', [{ ...check('test', 'passed'), newNotRun: ['reads the note'] }])
            }
          })

          for (const { run, approvals } of [failing, blocked, skipped]) {
            expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({ settled: false, conclusion })
            expect(approvals).toEqual([])
          }
        })
      ))
  })

  it('refuses to fix forward on a ChangeRequest whose branch Kitman did not put it on', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, { context: buildContext, input: { ...words, changeRequestId: 'cr-9' } })

        expect(Exit.isFailure(run.result) && String(run.result.cause)).toContain("ChangeRequest cr-9's branch")
      })
    ))

  describe('scope the reviewer judged', () => {
    const unmet = { met: false, unmet: ['Users can pick a locale'] }
    const scopeFindingId = 'scope: Users can pick a locale'

    it('sends an unmet item back as a blocking finding, and passes the gate once the reviewer says met', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
            verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
            children: { 'rallied/reviewed/review': review([], [], unmet), 'rallied/reviewed#2/review': review([]) }
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            settled: true,
            unsettled: [],
            rounds: 2
          })
          expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt).toContain(
            `- **blocker** \`${scopeFindingId}\``
          )
          expect(run.childLaunches.map(launch => launch.input)).toEqual([
            expect.objectContaining({ outcome: 'feature', claims: ['Tests pass'] }),
            expect.objectContaining({ outcome: 'feature', claims: ['Tests pass', 'Lint passes'] })
          ])
        })
      ))

    it('has each later round judge again what the round before it found unmet, which blocks until it is met', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const both = { met: false, unmet: [...unmet.unmet, 'Users can clear the locale'] }

          const rallied = (last: typeof unmet) =>
            testLoop(build, {
              context: buildContext,
              input: words,
              outputs: {
                ...synced,
                'implemented/implement': implemented,
                'rallied/fixed/fix': fixed(),
                'rallied/fixed#2/fix': fixed()
              },
              verifications: {
                'rallied/reviewed/verify': passing('r1'),
                'rallied/reviewed#2/verify': passing('r2'),
                'rallied/reviewed#3/verify': passing('r3')
              },
              children: {
                'rallied/reviewed/review': review([], [], both),
                'rallied/reviewed#2/review': review([], [], unmet),
                'rallied/reviewed#3/review': review([], [], last)
              }
            })

          const still = yield* rallied(unmet)

          expect(still.childLaunches.map(child => child.input)).toMatchObject([
            { head: 'r1' },
            { reviewed: 'r1', scope: both },
            { reviewed: 'r2', scope: unmet }
          ])
          expect(still.childLaunches[0]?.input).not.toHaveProperty('scope')
          expect(Exit.isSuccess(still.result) && still.result.value).toMatchObject({
            settled: false,
            unsettled: expect.arrayContaining(['Review found the scope unmet: Users can pick a locale']),
            scope: unmet
          })

          const done = yield* rallied({ met: true, unmet: [] })

          expect(Exit.isSuccess(done.result) && done.result.value).toMatchObject({ settled: true, unsettled: [] })

          // The Reviews those rounds start: both seats first, then only the code-review seat, on the fix.
          const agents = yield* Effect.forEach(still.childLaunches, child =>
            testLoop(reviewLoop, {
              input: child.input,
              outputs: {
                'seated[code-review]/review': { summary: 'Fine.', findings: [] },
                'seated[quality]/review': { summary: 'Fine.', findings: [] }
              }
            }).pipe(Effect.map(run => run.agentLaunches.map(launch => launch.agent).toSorted()))
          )

          expect(agents).toEqual([['code-reviewer', 'quality-reviewer'], ['code-reviewer'], ['code-reviewer']])
        })
      ))

    it('does not pass a settled rally as scope-met while the reviewer still finds it unmet', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { opened, activities } = host()

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: {
              ...synced,
              'implemented/implement': implemented,
              'rallied/fixed/fix': fixed([{ findingId: scopeFindingId, reason: 'The locale comes from the account' }])
            },
            verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
            children: {
              'rallied/reviewed/review': review([], [], unmet),
              'rallied/reviewed#2/review': review([], [{ findingId: scopeFindingId, accepted: true }], unmet)
            },
            activities
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            stopped: 'settled',
            settled: false,
            unsettled: ['Review found the scope unmet: Users can pick a locale']
          })
          expect(opened[0]?.body).toContain('- Review found the scope unmet: Users can pick a locale')
        })
      ))

    it('reports the scope as not judged when the review returned no scope', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { scope: _, ...unjudged } = review([])

          const run = yield* testLoop(build, {
            context: buildContext,
            input: words,
            outputs: { ...synced, 'implemented/implement': implemented },
            verifications: { 'rallied/reviewed/verify': passing('r1') },
            children: { 'rallied/reviewed/review': unjudged }
          })

          expect(Exit.isSuccess(run.result) && run.result.value).toMatchObject({
            settled: false,
            unsettled: ['Review has not judged the scope']
          })
        })
      ))
  })
})

describe('build, of a criterion the implementer answered after merge', () => {
  const scales = { criterion: 'Scales', status: 'after_merge', detail: 'needs production traffic' }

  const confirmed = {
    met: true,
    unmet: [],
    criteria: [{ criterion: 'Scales', status: 'after_merge' as const }],
    afterMerge: ['Scales']
  }

  const openScales = { met: false, unmet: ['Scales'], criteria: [{ criterion: 'Scales', status: 'open' as const }] }
  const metScales = { met: true, unmet: [], criteria: [{ criterion: 'Scales', status: 'met' as const }] }
  const carried = { met: true, unmet: [], afterMerge: ['Scales'] }

  const notConfirmed = 'Criterion not confirmed as after merge: Scales (needs production traffic)'

  const building = (script: Partial<TestLoopScript>, criteria: readonly Schema.Json[] = [scales]) => {
    const { opened, approvals, activities } = host()

    return Effect.map(
      testLoop(build, {
        context: buildContext,
        input: { taskId: 'task-1', land: false, outcome: 'feature' },
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: { 'rallied/reviewed/review': review([], [], confirmed) },
        activities,
        ...script,
        outputs: { ...synced, 'implemented/implement': { ...implemented, criteria }, ...script.outputs }
      }),
      run => ({ run, opened, approvals, output: Exit.isSuccess(run.result) ? changed(run.result.value) : undefined })
    )
  }

  it('gives it to Review for a Task without an Out of scope list, and lists it once Review confirms it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, opened, approvals, output } = yield* building({})

        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
          afterMergeCriteria: ['Scales']
        })
        expect(output).toMatchObject({
          settled: true,
          unsettled: [],
          afterMerge: [{ criterion: 'Scales', detail: 'needs production traffic' }]
        })
        expect(approvals).toHaveLength(1)
        expect(opened[0]?.body).toContain('- Scales: after merge, as Review confirmed (needs production traffic)')
      })
    ))

  it('leaves one Review did not confirm unsettled, and one it found not done unsettled once', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const silent = yield* building({ children: { 'rallied/reviewed/review': review([]) } })

        expect(silent.output).toMatchObject({ settled: false, unsettled: [notConfirmed] })
        expect(silent.output).not.toHaveProperty('afterMerge')
        expect(silent.approvals).toEqual([])

        const notDone = yield* building({
          input: { taskId: 'task-1', land: false, outcome: 'feature', maxRounds: 1 },
          children: {
            'rallied/reviewed/review': review([], [], openScales)
          }
        })

        expect(notDone.output?.unsettled.filter(item => item.includes('Scales'))).toEqual([
          'Review found the scope unmet: Scales'
        ])
        expect(notDone.approvals).toEqual([])

        const noOutcome = yield* building({
          input: { taskId: 'task-1', land: false, maxRounds: 1 },
          children: { 'rallied/reviewed/review': review([], [], openScales) }
        })

        expect(noOutcome.output?.unsettled.filter(item => item.includes('Scales'))).toEqual([
          'Review found the scope unmet: Scales'
        ])

        const another = yield* building({
          input: { taskId: 'task-1', land: false, maxRounds: 1 },
          children: { 'rallied/reviewed/review': review([], [], { met: false, unmet: ['Scales', 'Scales: memory'] }) }
        })

        expect(another.output?.unsettled.filter(item => item.includes('Scales'))).toEqual([
          'Unresolved blocker at scope: Scales: memory: The reviewer found this part of the Task not done.',
          'Review found the scope unmet: Scales'
        ])

        const met = yield* building({
          children: {
            'rallied/reviewed/review': review([], [], metScales)
          }
        })

        expect(met.output).toMatchObject({ settled: true, unsettled: [] })
        expect(met.output).not.toHaveProperty('afterMerge')
      })
    ))

  it('takes a criterion answered two ways as the less settled answer, once', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const notMet = { criterion: 'Scales', status: 'not_met' as const, detail: 'not built' }

        const { run, opened, output } = yield* building(
          { outputs: { 'implemented/criteria': { criteria: [scales, notMet] } } },
          [scales, notMet]
        )

        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).not.toHaveProperty(
          'afterMergeCriteria'
        )
        expect(output).toMatchObject({ settled: false, unsettled: ['Criterion not met: Scales (not built)'] })
        expect(output?.criteria).toEqual([notMet])
        expect(output).not.toHaveProperty('afterMerge')
        expect(opened[0]?.body.match(/- Scales:/g)).toHaveLength(1)

        const twice = yield* building(
          { input: { taskId: 'task-1', land: false }, children: { 'rallied/reviewed/review': review([]) } },
          [scales, { ...scales, detail: 'needs real users' }]
        )

        expect(twice.output?.unsettled).toEqual([notConfirmed])
      })
    ))

  it('reports each answer as not confirmed when its last review gave no scope', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { output } = yield* building({
          input: { taskId: 'task-1', land: false },
          children: { 'rallied/reviewed/review': Struct.omit(review([]), ['scope']) }
        })

        expect(output?.unsettled).toEqual([notConfirmed])
      })
    ))

  describe('as a Rebuild, from the scope its parent gave it', () => {
    const parent = { taskId: 'task-1', land: false, outcome: 'feature', reviewed: 'r0', scope: confirmed }

    const rebuildContext = {
      ...buildContext,
      startedBy: { kind: 'run' as const, runId: 'parent-run', attended: false }
    }

    it('keeps the confirmation when its implementer answers it after merge in the same words', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, output } = yield* building({
            context: rebuildContext,
            input: parent,
            children: {
              'rallied/reviewed/review': review([], [], carried)
            }
          })

          expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
            afterMergeCriteria: ['Scales'],
            scope: { afterMerge: ['Scales'] }
          })
          expect(output).toMatchObject({
            unsettled: [],
            afterMerge: [{ criterion: 'Scales', detail: 'needs production traffic' }]
          })
        })
      ))

    it('lists nothing after merge when its implementer answers it met', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, output } = yield* building(
            { context: rebuildContext, input: parent, children: { 'rallied/reviewed/review': review([]) } },
            [{ criterion: 'Scales', status: 'met', detail: 'a load test' }]
          )

          expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).not.toHaveProperty(
            'afterMergeCriteria'
          )
          expect(output).toMatchObject({ settled: true, unsettled: [] })
          expect(output).not.toHaveProperty('afterMerge')
        })
      ))

    it('gives its review the confirmation of the scope a person continuing the ChangeRequest gives it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, output } = yield* building({
            context: { ...buildContext, startedBy: { kind: 'person' as const, userId: 'user-1', attended: true } },
            input: parent,
            children: { 'rallied/reviewed/review': review([], [], carried) }
          })

          expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
            afterMergeCriteria: ['Scales'],
            scope: { afterMerge: ['Scales'] }
          })
          expect(output).toMatchObject({ unsettled: [], afterMerge: [scales].map(Struct.omit(['status'])) })
        })
      ))

    it('is what its parent Build reports, `afterMerge` included', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const afterMerge = [{ criterion: 'Scales', detail: 'needs production traffic' }]

          const { output } = yield* building({
            input: { taskId: 'task-1', outcome: 'feature', maxRounds: 1 },
            children: {
              'rallied/reviewed/review': review([]),
              'standing/rebuild': {
                changeRequest: { id: 'cr-1', number: '7', url: 'https://code.example/acme/app/pull/7' },
                revision: 'r2',
                tree: 'tree-r2',
                settled: true,
                unsettled: [],
                rounds: 1,
                stopped: 'settled',
                criteria: [scales],
                afterMerge,
                next: { changeRequestId: 'cr-1' }
              },
              'landed/land': { status: 'merged', reason: 'Merged at m1', fixRounds: 0, replies: 0 }
            },
            fullAuto: true
          })

          expect(output).toMatchObject({ settled: true, revision: 'r2', afterMerge })
        })
      ))
  })
})

describe('a Build gated on what its last review holds', () => {
  const taskOutOfScope = ['SAML']
  const line = 'The description says it is fast'
  const answer = { criterion: line, status: 'not_met', detail: 'not measured' }

  const building = (script: Partial<TestLoopScript>, criteria: readonly Schema.Json[] = []) => {
    const { opened, activities } = host()

    return Effect.map(
      testLoop(build, {
        context: buildContext,
        input: { taskId: 'task-1', land: false, taskOutOfScope, maxRounds: 1 },
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: { 'rallied/reviewed/review': review([]) },
        activities,
        ...script,
        outputs: {
          ...synced,
          'implemented/implement': { ...implemented, criteria },
          'implemented/criteria': { criteria },
          ...script.outputs
        }
      }),
      run => ({ run, opened })
    )
  }

  const unsettledOf = (run: { readonly result: Exit.Exit<BuildOutput, unknown> }) =>
    Exit.isSuccess(run.result) ? changed(run.result.value).unsettled : ['the Build failed']

  it('has nothing unsettled when its review leaves only a gap from a plain line', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const gap = {
          id: 'gap: Reads well',
          severity: 'minor' as const,
          file: '',
          line: 0,
          detail: 'No acceptance criterion states it.',
          seats: ['code-review']
        }

        const { run } = yield* building({
          input: { ...words, maxRounds: 1 },
          children: {
            'rallied/reviewed/review': { ...review([gap]), scope: { met: true, unmet: [], gaps: ['Reads well'] } }
          }
        })

        expect(unsettledOf(run)).toEqual([])
      })
    ))

  it('discards a not met answer on a line the review gives the disposition gap, and holds one on an unmet criterion', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const gapped = yield* building(
          {
            children: {
              'rallied/reviewed/review': {
                ...review([]),
                scope: { met: true, unmet: [], gaps: [line], criteria: [{ criterion: line, status: 'gap' }] }
              }
            }
          },
          [answer]
        )

        expect(unsettledOf(gapped.run)).toEqual([])
        expect(gapped.opened[0]?.body).toContain(
          `- ${line}: not an acceptance criterion of the Task, reported as a gap (answered not met: not measured)`
        )

        const unmet = yield* building(
          { children: { 'rallied/reviewed/review': review([], [], { met: false, unmet: [line] }) } },
          [answer]
        )

        expect(unsettledOf(unmet.run)).toContain(`Criterion not met: ${line} (not measured)`)
      })
    ))

  it('blocks on a check that fails on the head as a regression only where it passed on the base', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const failing = (baseline: { readonly baseline?: 'passed' }) =>
          verified('r1', [{ ...check('test', 'failed'), ...baseline }])

        const regressed = checkFindings(failing({ baseline: 'passed' }))
        const unknown = checkFindings(failing({}))

        expect(regressed).toMatchObject([
          {
            id: 'check: test',
            severity: 'blocker',
            basis: 'regression',
            cites: '`bun run test` fails on the head and passed on the base.'
          }
        ])
        expect(unknown).toMatchObject([{ id: 'check: test', severity: 'blocker' }])
        expect(unknown[0]).not.toHaveProperty('basis')
        expect(unknown[0]?.detail).toContain('no result on the base shows it passed there')

        for (const baseline of [{ baseline: 'passed' as const }, {}]) {
          const { run } = yield* building({
            input: { ...words, maxRounds: 1 },
            verifications: { 'rallied/reviewed/verify': failing(baseline) }
          })

          expect(unsettledOf(run)).toContain('test fails on the head tree tree-r1')
        }
      })
    ))
})

describe('a Build that leaves minor findings for later', () => {
  const nit = merged('minor', 'src/cache.ts', 3, 'Name the constant')
  const fresh = merged('minor', 'src/cache.ts', 9, 'Inline the helper')
  const key = merged('major', 'src/cache.ts', 40, 'The key ignores the locale')
  const given = { taskId: 'task-minors', taskKey: 'KIT-90' }
  const theirs = { id: 'cr-9', number: '9', url: 'https://code.example/acme/app/pull/9' }

  type FollowUpRequest = Parameters<typeof followUp>[1]

  /** A followUp double that records each request and answers with `answer`. */
  const filing = (answer: (request: FollowUpRequest) => Effect.Effect<FollowUpResult, StepFailed>) => {
    const requests: FollowUpRequest[] = []

    return {
      requests,
      followUp: { run: (request: FollowUpRequest) => Effect.suspend(() => (requests.push(request), answer(request))) }
    }
  }

  const filedAs =
    (taskId: string, taskKey: string, added = 0, created = false) =>
    () =>
      Effect.succeed({ taskId, taskKey, created, added })

  const noParkedState = () =>
    Effect.fail(new StepFailed({ step: 'minors-follow-up', reason: 'No state', code: 'follow_up_no_parked_state' }))

  const building = (
    findings: readonly MergedFinding[],
    answer: (request: FollowUpRequest) => Effect.Effect<FollowUpResult, StepFailed>,
    more: { readonly continues?: boolean; readonly minorsTask?: typeof given; readonly taskId?: string | null } = {}
  ) =>
    Effect.gen(function* () {
      const { opened, activities } = host()
      const comments: { readonly changeRequestId: string; readonly body: string }[] = []
      const filed = filing(answer)

      const run = yield* testLoop(build, {
        context:
          more.continues === true
            ? {
                continuing: {
                  changeRequestId: 'cr-9',
                  number: '9',
                  url: theirs.url,
                  branch: 'fix/theirs',
                  targetBranch: 'main'
                }
              }
            : buildContext,
        input: {
          outcome: 'feature',
          land: false,
          ...(more.taskId === null ? { words: 'Cache sessions per locale' } : { taskId: more.taskId ?? 'task-1' }),
          ...(more.continues === true ? { changeRequestId: 'cr-9' } : undefined),
          ...(more.minorsTask === undefined ? undefined : { minorsTask: more.minorsTask })
        },
        outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [] } },
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: { 'rallied/reviewed/review': review(findings) },
        activities: {
          ...activities,
          ...filed,
          comment: { run: request => Effect.sync(() => void comments.push(request)) }
        }
      })

      return { run, opened, comments, requests: filed.requests }
    })

  const outputOf = (run: { readonly result: Exit.Exit<BuildOutput, unknown> }) => {
    if (Exit.isFailure(run.result)) throw new Error(String(run.result.cause))

    return changed(run.result.value)
  }

  it('sends the fixer the major and not the minor of a round with both open', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
          verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
          children: { 'rallied/reviewed/review': review([key, nit]), 'rallied/reviewed#2/review': review([nit]) },
          activities: host().activities
        })

        const prompt = run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.prompt ?? ''

        expect(prompt).toContain(key.detail)
        expect(prompt).not.toContain(nit.detail)
        expect(outputOf(run)).toMatchObject({ settled: true, rounds: 2 })
      })
    ))

  it('files the minors in one follow-up Task and names it in the description of the ChangeRequest it opens', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, opened, requests } = yield* building([nit, fresh], filedAs('task-minors', 'KIT-90', 0, true))

        expect(requests).toEqual([
          {
            kind: 'minors',
            title: 'Review follow-ups: Cache sessions per locale',
            body: expect.stringContaining('`r1`'),
            acceptanceCriteria: ['src/cache.ts:3: Name the constant', 'src/cache.ts:9: Inline the helper'],
            promise: 'Each minor finding Review left on this change is fixed or dismissed.',
            existing: 'add_criteria'
          }
        ])
        expect(requests[0]).not.toHaveProperty('subject')
        expect(opened[0]?.body).toContain(
          '## Left for later\n\nFiled as KIT-90.\n\n- src/cache.ts:3: Name the constant\n\n- src/cache.ts:9: Inline the helper'
        )
        expect(outputOf(run).followUp).toEqual({ taskId: 'task-minors', taskKey: 'KIT-90', added: 2 })
      })
    ))

  it('names the follow-up Task in the report comment of a ChangeRequest it continues, leaving its description alone', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, opened, comments, requests } = yield* building([nit], filedAs('task-minors', 'KIT-90', 0, true), {
          continues: true
        })

        expect(requests).toHaveLength(1)
        expect(opened).toEqual([])
        expect(comments).toEqual([
          expect.objectContaining({
            changeRequestId: 'cr-9',
            body: expect.stringContaining('## Left for later\n\nFiled as KIT-90.')
          })
        ])
        expect(outputOf(run).followUp).toMatchObject({ taskKey: 'KIT-90' })
      })
    ))

  it('files nothing with no minor open and no minorsTask, nor for a Build with no Task', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const clean = yield* building([], filedAs('task-minors', 'KIT-90'))

        expect(clean.requests).toEqual([])
        expect(clean.opened[0]?.body).not.toContain('Left for later')
        expect(outputOf(clean.run)).not.toHaveProperty('followUp')

        const fromWords = yield* building([nit], filedAs('task-minors', 'KIT-90'), { taskId: null })

        expect(fromWords.requests).toEqual([])
        expect(fromWords.opened[0]?.body).toContain('## Left for later\n\n- src/cache.ts:3: Name the constant')
        expect(outputOf(fromWords.run)).not.toHaveProperty('followUp')
      })
    ))

  it('goes on with the minors unfiled when the Team has no state where a Task waits', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, opened, requests } = yield* building([nit], noParkedState)

        expect(requests).toHaveLength(1)
        expect(opened[0]?.body).toContain('## Left for later\n\n- src/cache.ts:3: Name the constant')
        expect(opened[0]?.body).not.toContain('Filed as')
        expect(outputOf(run)).not.toHaveProperty('followUp')
      })
    ))

  it('fails as the followUp Step fails any other way', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run } = yield* building([nit], () =>
          Effect.fail(new StepFailed({ step: 'minors-follow-up', reason: 'Kitman is down' }))
        )

        expect(Exit.isFailure(run.result) && JSON.stringify(run.result.cause)).toContain('Kitman is down')
      })
    ))

  describe('given minorsTask, as a Rebuild is, continuing the ChangeRequest', () => {
    it('makes no call with no minor, and still names the given Task in its report', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, comments, requests } = yield* building([], filedAs('task-minors', 'KIT-90'), {
            continues: true,
            minorsTask: given
          })

          expect(requests).toEqual([])
          expect(comments[0]?.body).toContain('## Left for later\n\nEarlier minor findings are filed as KIT-90.')
          expect(outputOf(run).followUp).toEqual({ ...given, added: 0 })
        })
      ))

    it('reports the given Task with the count the Step returned when it files there', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, comments, requests } = yield* building([fresh], filedAs('task-minors', 'KIT-90', 1), {
            continues: true,
            minorsTask: given
          })

          expect(requests).toMatchObject([{ kind: 'minors', existing: 'add_criteria' }])
          expect(comments[0]?.body).toContain('## Left for later\n\nFiled as KIT-90.\n\n- src/cache.ts:9')
          expect(outputOf(run).followUp).toEqual({ ...given, added: 1 })
        })
      ))

    it('names the new Task and the given one when the Step files anew', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, comments } = yield* building([fresh], filedAs('task-new', 'KIT-91', 0, true), {
            continues: true,
            minorsTask: given
          })

          expect(comments[0]?.body).toContain('Filed as KIT-91. Earlier minor findings are filed as KIT-90.')
          expect(outputOf(run).followUp).toEqual({ taskId: 'task-new', taskKey: 'KIT-91', added: 1 })
        })
      ))

    it('keeps the given Task and lists the new minor as not filed when the Team has no state where a Task waits', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { run, comments } = yield* building([fresh], noParkedState, { continues: true, minorsTask: given })

          expect(comments[0]?.body).toContain(
            '## Left for later\n\nEarlier minor findings are filed as KIT-90. These could not be filed, because the Team has no state where a Task waits:\n\n- src/cache.ts:9: Inline the helper'
          )
          expect(outputOf(run).followUp).toEqual({ ...given, added: 0, unfiled: 1 })
        })
      ))
  })

  it('files, and does not fix, a rebutted major the next review lowers to a minor without accepting the rebuttal', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()
        const filed = filing(filedAs('task-minors', 'KIT-90', 0, true))
        const lowered = { ...key, severity: 'minor' as const }
        const reason = 'Every caller passes the locale'

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1', outcome: 'feature', land: false },
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, criteria: [] },
            'rallied/fixed/fix': fixed([{ findingId: key.id, reason }])
          },
          verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied/reviewed#2/verify': passing('r2') },
          children: {
            'rallied/reviewed/review': review([key]),
            'rallied/reviewed#2/review': review([lowered], [{ findingId: key.id, accepted: false }])
          },
          activities: { ...activities, ...filed }
        })

        const rebutted = `(rebutted: ${reason}; the reviewers did not accept it)`

        expect(run.agentLaunches.map(launch => launch.step)).not.toContain('rallied/fixed#2/fix')
        expect(outputOf(run)).toMatchObject({ settled: true, stopped: 'settled', rounds: 2 })
        expect(filed.requests[0]?.acceptanceCriteria).toEqual([
          `src/cache.ts:40: The key ignores the locale ${rebutted}`
        ])
        expect(opened[0]?.body).toContain(`- src/cache.ts:40: The key ignores the locale ${rebutted}`)
      })
    ))

  describe('and builds again', () => {
    const rebuilt = (followUp?: { readonly taskId: string; readonly taskKey: string; readonly added: number }) => ({
      changeRequest: { id: 'cr-1', number: '7', url: 'https://code.example/acme/app/pull/7' },
      revision: 'r2',
      tree: 'tree-r2',
      settled: true,
      unsettled: [],
      rounds: 1,
      stopped: 'settled',
      criteria: [],
      next: { changeRequestId: 'cr-1' },
      ...(followUp === undefined ? undefined : { followUp })
    })

    const rebuilding = (rebuild: ReturnType<typeof rebuilt>) =>
      Effect.gen(function* () {
        const filed = filing(filedAs('task-minors', 'KIT-90', 0, true))

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1', outcome: 'feature', maxRounds: 1 },
          outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: [] } },
          verifications: { 'rallied/reviewed/verify': passing('r1') },
          children: {
            'rallied/reviewed/review': review([key, nit]),
            'standing/rebuild': rebuild,
            'landed/land': { status: 'merged', reason: 'Merged at m1', fixRounds: 0, replies: 0 }
          },
          fullAuto: true,
          activities: { ...host().activities, ...filed }
        })

        return run
      })

    it('gives standing and the Rebuild the Task it filed, and reports its own count after a Rebuild that added none', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* rebuilding(rebuilt({ ...given, added: 0 }))

          expect(run.visits.find(visit => visit.name === 'standing')?.payload).toMatchObject({ minorsTask: given })
          expect(run.childLaunches.find(child => child.step === 'standing/rebuild')?.input).toMatchObject({
            minorsTask: given
          })
          expect(outputOf(run).followUp).toEqual({ ...given, added: 1 })
        })
      ))

    it('adds up both counts after a Rebuild that added a minor to the same Task', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* rebuilding(rebuilt({ ...given, added: 1 }))

          expect(outputOf(run).followUp).toEqual({ ...given, added: 2 })
        })
      ))
  })
})

describe('build, landing a change with criteria shown after merge', () => {
  const answer = (criterion: string) => ({
    criterion,
    status: 'after_merge',
    detail: `${criterion.slice(0, 5)} needs traffic`
  })

  const confirming = (criteria: readonly string[]) => ({
    met: true,
    unmet: [],
    criteria: criteria.map(criterion => ({ criterion, status: 'after_merge' as const })),
    afterMerge: criteria
  })

  const mergedAt = (revision?: string) => ({
    status: 'merged' as const,
    reason: 'Merged',
    fixRounds: 0,
    replies: 0,
    ...(revision === undefined ? undefined : { revision })
  })

  /** A followUp double that refuses what the Step would and files once per kind and subject, across Builds. */
  const tracker = () => {
    const requests: { readonly step: string; readonly request: typeof FollowUpRequest.Type }[] = []
    const open = new Map<string, string>()

    const run = (request: typeof FollowUpRequest.Type, step: string) =>
      Effect.map(Schema.decodeEffect(FollowUpRequest)(request).pipe(Effect.orDie), decoded => {
        const identity = JSON.stringify([decoded.kind, ...(decoded.subject ?? [])])
        const known = open.get(identity)
        const taskKey = known ?? `KIT-${open.size + 1}`

        open.set(identity, taskKey)
        requests.push({ step, request: decoded })

        return { taskId: `task-${taskKey}`, taskKey, created: known === undefined, added: 0 }
      })

    return { requests, run }
  }

  const landing = (
    criteria: readonly string[],
    script: Partial<TestLoopScript> & { readonly followUp?: NonNullable<TestLoopScript['activities']>['followUp'] } = {}
  ) => {
    const { activities, noted } = host()

    return Effect.map(
      testLoop(build, {
        context: buildContext,
        input: { taskId: 'task-1', outcome: 'feature' },
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: { 'rallied/reviewed/review': review([], [], confirming(criteria)), 'landed/land': mergedAt('m1') },
        ...script,
        activities: { ...activities, ...(script.followUp === undefined ? undefined : { followUp: script.followUp }) },
        outputs: { ...synced, 'implemented/implement': { ...implemented, criteria: criteria.map(answer) } }
      }),
      run => ({ run, noted, output: Exit.isSuccess(run.result) ? changed(run.result.value) : undefined })
    )
  }

  it('files one Show Task per criterion, with the merge revision and the detail, and names them in its Output', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const filing = tracker()
        const { output } = yield* landing(['Scales', 'Hit rate is visible'], { followUp: { run: filing.run } })

        expect(filing.requests.map(entry => entry.step)).toEqual(['show-task[1]/file', 'show-task[2]/file'])
        expect(filing.requests[0]?.request).toMatchObject({
          kind: 'show',
          subject: ['Scales'],
          title: 'Show: Scales',
          acceptanceCriteria: ['Scales'],
          promise: 'The merged change shows: Scales',
          outcome: 'investigation',
          existing: 'keep'
        })
        expect(filing.requests[0]?.request.body).toContain('m1')
        expect(filing.requests[0]?.request.body).toContain('Scale needs traffic')
        expect(filing.requests[0]?.request.body).toContain('https://code.example/acme/app/pull/7')
        expect(output?.showTasks).toEqual([
          { criterion: 'Scales', taskId: 'task-KIT-1', taskKey: 'KIT-1' },
          { criterion: 'Hit rate is visible', taskId: 'task-KIT-2', taskKey: 'KIT-2' }
        ])
      })
    ))

  it('files them for a ChangeRequest merged outside the Run, with the head the last review read', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const filing = tracker()

        const { output } = yield* landing(['Scales'], {
          followUp: { run: filing.run },
          children: { 'rallied/reviewed/review': review([], [], confirming(['Scales'])), 'landed/land': mergedAt() }
        })

        expect(filing.requests).toHaveLength(1)
        expect(filing.requests[0]?.request.body).toContain('merged outside this Run')
        expect(filing.requests[0]?.request.body).toContain('r1')
        expect(output?.showTasks).toHaveLength(1)
      })
    ))

  it('sends a long criterion whole, and tells criteria that differ only at their end apart, across Builds too', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const filing = tracker()
        const huge = 'x'.repeat(25_000)
        const first = `${'y'.repeat(450)} first`
        const second = `${'y'.repeat(450)} second`

        const long = yield* landing([huge, first, second], { followUp: { run: filing.run } })

        expect(Exit.isSuccess(long.run.result)).toBe(true)
        expect(filing.requests.map(entry => entry.request.subject)).toEqual([[huge], [first], [second]])
        expect(new Set(long.output?.showTasks?.map(task => task.taskKey)).size).toBe(3)

        const later = yield* landing([first], { followUp: { run: filing.run } })

        expect(filing.requests[3]?.request).toMatchObject({ kind: 'show', subject: [first] })
        expect(later.output?.showTasks).toEqual(long.output?.showTasks?.filter(task => task.criterion === first))
      })
    ))

  it('files none when it does not merge, has nothing after merge, or has no Task', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const filing = tracker()
        const followUp = { run: filing.run }

        const open = yield* landing(['Scales'], {
          followUp,
          input: { taskId: 'task-1', outcome: 'feature', land: false }
        })

        expect(open.output).not.toHaveProperty('showTasks')

        const takenOver = yield* landing(['Scales'], {
          followUp,
          children: {
            'rallied/reviewed/review': review([merged('blocker', 'src/cache.ts', 40, 'The key ignores the locale')])
          },
          answers: { 'standing/unsettled': 'taken_over' }
        })

        expect(takenOver.run.childLaunches.map(child => child.step)).not.toContain('landed/land')
        expect(takenOver.output).not.toHaveProperty('showTasks')

        for (const status of ['ready', 'needs_you', 'handed_back'] as const) {
          const unmerged = yield* landing(['Scales'], {
            followUp,
            children: {
              'rallied/reviewed/review': review([], [], confirming(['Scales'])),
              'landed/land': { ...mergedAt(), status }
            }
          })

          expect(unmerged.output).not.toHaveProperty('showTasks')
        }

        const nothing = yield* landing([], { followUp })

        expect(nothing.output).not.toHaveProperty('showTasks')

        const taskless = yield* landing(['Scales'], { followUp, input: { ...words, land: true } })

        expect(taskless.output).not.toHaveProperty('showTasks')
        expect(filing.requests).toEqual([])
      })
    ))

  it('completes and notes the criteria still to show when the Team has no state to park a Task in', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, noted, output } = yield* landing(['Scales', 'Hit rate is visible'], {
          followUp: {
            run: (_request: typeof FollowUpRequest.Type, step: string) =>
              Effect.fail(new StepFailed({ step, reason: 'no parked state', code: 'follow_up_no_parked_state' }))
          }
        })

        expect(Exit.isSuccess(run.result)).toBe(true)
        expect(output).not.toHaveProperty('showTasks')
        expect(noted).toHaveLength(1)
        expect(noted[0]?.text).toContain('- Scales')
        expect(noted[0]?.text).toContain('- Hit rate is visible')
      })
    ))

  it('fails on any other followUp failure', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run } = yield* landing(['Scales'], {
          followUp: {
            run: (_request: typeof FollowUpRequest.Type, step: string) =>
              Effect.fail(new StepFailed({ step, reason: 'down' }))
          }
        })

        expect(Exit.isFailure(run.result)).toBe(true)
      })
    ))
})

describe('build, of a Task whose criteria serve more than one promise', () => {
  const kept = { criterion: 'Prints totals', status: 'met', detail: 'src/totals.test.ts' }
  const movedText = 'Emails the totals'
  const moved = { criterion: movedText, status: 'split', detail: 'moved to a new Task' }
  const notMet = { criterion: 'Works offline', status: 'not_met', detail: 'needs the network' }
  const entry = { criteria: [movedText], body: 'Email the totals.' }

  const loopOf = (id: string, properties: readonly string[]): CallableLoop => ({
    id,
    title: id,
    input: [],
    inputSchema: { type: 'object', properties: Object.fromEntries(properties.map(name => [name, {}])) },
    output: { type: 'object' },
    ends: [],
    capabilities: []
  })

  const told = [loopOf('review', ['taskSplit', 'taskSplitAsked']), loopOf('build', ['taskSplit', 'taskSplitAsked'])]

  type Filing = (request: typeof SplitOffRequest.Type, step: string) => Effect.Effect<SplitOffResult, StepFailed>

  const filed = (request: { readonly criteria: readonly string[] }) =>
    Effect.succeed<SplitOffResult>({
      taskId: 'task-split',
      taskKey: 'KIT-9',
      created: true,
      pickup: true,
      criteria: [...request.criteria],
      dropped: []
    })

  const refused =
    (code: string): Filing =>
    (_request, step) =>
      Effect.fail(new StepFailed({ step, code, reason: 'Refused' }))

  const building = (
    script: Partial<TestLoopScript> & {
      readonly answered?: readonly Schema.Json[]
      readonly entries?: readonly Schema.Json[] | undefined
      readonly loops?: readonly CallableLoop[]
      readonly filing?: Filing
    } = {}
  ) => {
    const { opened, approvals, activities } = host()
    const requests: Schema.Json[] = []
    const { answered = [kept, moved], entries: _entries, loops = told, filing = filed, ...rest } = script
    const split = 'entries' in script ? script.entries : [entry]

    return Effect.map(
      testLoop(build, {
        context: buildContext,
        input: { taskId: 'task-1', outcome: 'feature', land: false, taskSplit: [] },
        verifications: { 'rallied/reviewed/verify': passing('r1') },
        children: { 'rallied/reviewed/review': review([]) },
        ...rest,
        activities: {
          ...activities,
          loopCatalog: { callable: () => Effect.succeed({ loops: [...loops] }) },
          splitOff: {
            run: (request: typeof SplitOffRequest.Type, step: string) =>
              Effect.suspend(() => {
                requests.push({
                  criteria: [...request.criteria],
                  body: request.body,
                  ...(request.outcome === undefined ? undefined : { outcome: request.outcome })
                })

                return filing(request, step)
              })
          },
          ...rest.activities
        },
        outputs: {
          ...synced,
          'implemented/implement': {
            ...implemented,
            criteria: [...answered],
            ...(split === undefined ? undefined : { split: [...split] })
          },
          ...rest.outputs
        }
      }),
      run => ({ run, opened, approvals, requests })
    )
  }

  const promptOf = (run: { readonly agentLaunches: readonly { readonly step: string; readonly prompt: string }[] }) =>
    run.agentLaunches.find(launch => launch.step === 'implemented/implement')?.prompt ?? ''

  const output = (run: { readonly result: Exit.Exit<BuildOutput, unknown> }) => {
    if (Exit.isFailure(run.result)) throw new Error(String(run.result.cause))

    return changed(run.result.value)
  }

  const reviewInput = (
    run: { readonly childLaunches: readonly { readonly step: string; readonly input: Schema.Json }[] },
    step = 'rallied/reviewed/review'
  ) => run.childLaunches.find(child => child.step === step)?.input

  const ReviewLists = Schema.Struct({
    unmetCriteria: Schema.optional(Schema.Array(Schema.String)),
    metCriteria: Schema.optional(Schema.Array(Schema.String)),
    afterMergeCriteria: Schema.optional(Schema.Array(Schema.String)),
    unsplitCriteria: Schema.optional(Schema.Array(Schema.String))
  })

  /** The criteria lists a Review was given. */
  const listsOf = (input: Schema.Json | undefined) =>
    JSON.stringify(input === undefined ? [] : Schema.decodeUnknownSync(ReviewLists)(input))

  const asks = 'ask the person one Question with the Kitman `ask` tool and its `split` argument'

  it('asks for the split Question when it can tell its later Runs, files the approved entry, and never counts the moved criterion unmet', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, opened, requests } = yield* building()

        expect(promptOf(run)).toContain(asks)
        expect(promptOf(run)).toContain('`Split`')
        expect(promptOf(run)).toContain('`Build it whole`')
        expect(requests).toEqual([{ criteria: [movedText], body: entry.body, outcome: 'feature' }])
        expect(run.steps.map(step => step.name)).toContain('split-filed[1]/file')

        const result = output(run)

        expect(result).toMatchObject({
          settled: true,
          unsettled: [],
          split: [{ criteria: [movedText], taskId: 'task-split', taskKey: 'KIT-9' }]
        })
        expect(listsOf(reviewInput(run))).not.toContain(movedText)
        expect(opened[0]?.body).toContain(`${movedText}: split off to KIT-9`)
      })
    ))

  it('does not ask, and files nothing, from words, with an earlier split, or without taskSplit', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const cases: readonly Partial<TestLoopScript>[] = [
          { input: { words: 'Print totals', outcome: 'feature', land: false, taskSplit: [] } },
          {
            input: {
              taskId: 'task-1',
              outcome: 'feature',
              land: false,
              taskSplit: [{ criteria: ['Mails'], taskKey: 'KIT-8' }]
            }
          },
          { input: { taskId: 'task-1', outcome: 'feature', land: false } }
        ]

        for (const script of cases) {
          const { run, requests } = yield* building(script)

          expect(promptOf(run)).not.toContain(asks)
          expect(requests).toEqual([])
          expect(Exit.isSuccess(run.result) && run.result.value).not.toHaveProperty('split', [
            { criteria: [movedText], taskId: 'task-split', taskKey: 'KIT-9' }
          ])
        }
      })
    ))

  it('does not ask, and files nothing, when a Loop it calls is missing or does not declare the split fields', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const loops of [
          [loopOf('review', ['taskSplitAsked']), loopOf('build', ['taskSplit', 'taskSplitAsked'])],
          [loopOf('review', ['taskSplit', 'taskSplitAsked'])]
        ]) {
          const { run, requests } = yield* building({ loops })

          expect(promptOf(run)).not.toContain(asks)
          expect(requests).toEqual([])
          expect(output(run).unsettled).toContain(`Criterion not met: ${movedText} (${moved.detail})`)
          expect(output(run)).not.toHaveProperty('split')
        }
      })
    ))

  it('counts a criterion answered split as not met, and files nothing, for a Build whose Input has no taskSplit', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, requests } = yield* building({ input: { taskId: 'task-1', outcome: 'feature', land: false } })

        expect(requests).toEqual([])
        expect(output(run).unsettled).toContain(`Criterion not met: ${movedText} (${moved.detail})`)
        expect(reviewInput(run)).toMatchObject({ unsplitCriteria: [movedText] })
      })
    ))

  it('files the split a person approved at implement of a bug, so Review counts it split and nobody asks again', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, requests } = yield* building({
          input: { taskId: 'task-1', outcome: 'bug', land: false, taskSplit: [] },
          outputs: { 'reproduced/reproduce': { check: regression, summary: 'Added a failing test' } },
          verifications: {
            'reproduced/verify': verified('r0', [check('regression', 'failed')]),
            'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')])
          }
        })

        expect(run.visits.find(({ name }) => name === 'reproduced')).toMatchObject({ outcome: 'Reproduced' })
        expect(promptOf(run)).toContain(asks)
        expect(requests).toEqual([{ criteria: [movedText], body: entry.body, outcome: 'bug' }])
        expect(output(run)).toMatchObject({
          unsettled: [],
          split: [{ criteria: [movedText], taskId: 'task-split', taskKey: 'KIT-9' }]
        })
        // Review is given nothing about the moved criterion to flag, so no fix Step asks about it again.
        expect(listsOf(reviewInput(run))).not.toContain(movedText)
      })
    ))

  it('continuing a ChangeRequest, finds the split a person approved there and never has Review judge it unsplit', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, requests } = yield* building({
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://code.example/acme/app/pull/7',
              branch: 'kitman/KIT-2/run-1',
              targetBranch: 'main',
              lastRunId: 'run-1',
              lastRunStatus: 'failed'
            }
          },
          input: { taskId: 'task-1', outcome: 'feature', land: false, changeRequestId: 'cr-1', taskSplit: [] }
        })

        expect(promptOf(run)).not.toContain(asks)
        expect(requests).toEqual([{ criteria: [movedText], body: entry.body, outcome: 'feature' }])
        expect(output(run)).toMatchObject({
          unsettled: [],
          split: [{ criteria: [movedText], taskId: 'task-split', taskKey: 'KIT-9' }]
        })
        expect(listsOf(reviewInput(run))).not.toContain(movedText)
      })
    ))

  const filedOnAnswer = {
    'split:filed': {
      taskSplit: [{ criteria: [movedText], taskId: 'task-split', taskKey: 'KIT-9' }],
      taskSplitAsked: []
    }
  }

  it('counts a split a person approved at a fix Step, or without the implementer restating it, as split, and asks nothing again', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const askedToSplit = { criterion: movedText, status: 'not_met', detail: 'asked the person to split it off' }
        const stillUnmet = { 'implemented/criteria': { criteria: [kept, askedToSplit] } }

        const cases: readonly Parameters<typeof building>[0][] = [
          { answered: [kept, askedToSplit], entries: undefined, hostSteps: filedOnAnswer, outputs: stillUnmet },
          { answered: [kept, moved], entries: undefined, hostSteps: filedOnAnswer },
          {
            answered: [kept, askedToSplit],
            entries: undefined,
            hostSteps: filedOnAnswer,
            input: { taskId: 'task-1', outcome: 'bug', land: false, taskSplit: [] },
            outputs: { ...stillUnmet, 'reproduced/reproduce': { check: regression, summary: 'Added a failing test' } },
            verifications: {
              'reproduced/verify': verified('r0', [check('regression', 'failed')]),
              'rallied/reviewed/verify': verified('r1', [check('regression', 'passed')])
            }
          }
        ]

        for (const script of cases) {
          const { run, opened, requests } = yield* building(script)

          expect(requests).toEqual([])
          expect(output(run)).toMatchObject({
            settled: true,
            unsettled: [],
            split: [{ criteria: [movedText], taskId: 'task-split', taskKey: 'KIT-9' }]
          })
          expect(output(run).criteria).toContainEqual(
            expect.objectContaining({ criterion: movedText, status: 'split' })
          )
          expect(opened[0]?.body).toContain(`${movedText}: split off to KIT-9`)
          expect(run.questions).toEqual([])
        }
      })
    ))

  it('adds a split a person approved during the Build to the one the Task had when it started', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const earlier = { criteria: ['Mails'], taskKey: 'KIT-8' }

        const { run, requests } = yield* building({
          input: { taskId: 'task-1', outcome: 'feature', land: false, taskSplit: [earlier] },
          entries: undefined,
          hostSteps: {
            'split:filed': {
              taskSplit: [earlier, { criteria: [movedText], taskId: 'task-split', taskKey: 'KIT-9' }],
              taskSplitAsked: []
            }
          }
        })

        expect(requests).toEqual([])
        expect(output(run)).toMatchObject({
          unsettled: [],
          split: [earlier, { criteria: [movedText], taskId: 'task-split', taskKey: 'KIT-9' }]
        })
      })
    ))

  it('goes on when Kitman refuses the entry, and has Review judge the criterion as unsplit', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const code of ['split_not_approved', 'split_no_state']) {
          const { run } = yield* building({ filing: refused(code) })
          const result = output(run)

          expect(result).not.toHaveProperty('split')
          expect(result.unsettled).toContain(`Criterion not met: ${movedText} (${moved.detail})`)
          expect(reviewInput(run)).toMatchObject({ unsplitCriteria: [movedText] })
          expect(reviewInput(run)).not.toHaveProperty('unmetCriteria')
        }
      })
    ))

  it('fails on any other failure of the Step', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run } = yield* building({ filing: refused('boom') })

        expect(Exit.isFailure(run.result)).toBe(true)
      })
    ))

  it("settles nothing by a report of a refused entry's criterion as put out of scope", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, approvals } = yield* building({
          filing: refused('split_not_approved'),
          input: { taskId: 'task-1', outcome: 'feature', land: false, taskSplit: [], taskOutOfScope: ['SAML'] },
          children: {
            'rallied/reviewed/review': {
              ...review([]),
              scope: {
                met: true,
                unmet: [],
                reported: [movedText],
                criteria: [{ criterion: movedText, status: 'reported' }]
              }
            }
          }
        })

        expect(output(run).unsettled).toContain(`Criterion not met: ${movedText} (${moved.detail})`)
        expect(approvals).toEqual([])
      })
    ))

  it("takes Review judging a refused entry's criterion met for a Task with no Out of scope list, and only that", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const judged = (status: string) => ({
          filing: refused('split_not_approved'),
          answered: [kept, moved, notMet],
          input: { taskId: 'task-1', outcome: 'feature', land: false, taskSplit: [], maxRounds: 1 },
          outputs: { 'implemented/criteria': { criteria: [kept, moved, notMet] } },
          children: {
            'rallied/reviewed/review': {
              ...review([]),
              scope: {
                met: status === 'met',
                unmet: status === 'met' ? [] : [movedText],
                criteria: [{ criterion: movedText, status }]
              }
            }
          }
        })

        const met = yield* building(judged('met'))
        const result = output(met.run)

        expect(result.unsettled.filter(item => item.includes(movedText))).toEqual([])
        expect(result.unsettled).toContain(`Criterion not met: ${notMet.criterion} (${notMet.detail})`)
        expect(met.opened[0]?.body).toContain(`${movedText}: met, as Review judged it`)
        expect(reviewInput(met.run)).not.toHaveProperty('unmetCriteria')

        for (const status of ['open', 'out_of_scope']) {
          const open = yield* building(judged(status))

          expect(output(open.run).unsettled).toContain(`Criterion not met: ${movedText} (${moved.detail})`)
        }

        const listed = judged('out_of_scope')

        const apart = yield* building({
          ...listed,
          input: { ...listed.input, taskOutOfScope: ['SAML'] },
          children: {
            'rallied/reviewed/review': {
              ...review([]),
              scope: {
                met: true,
                unmet: [],
                outOfScope: [{ part: movedText, item: 'SAML' }],
                criteria: [{ criterion: movedText, status: 'out_of_scope', item: 'SAML' }]
              }
            }
          }
        })

        expect(output(apart.run).unsettled).toContain(`Criterion not met: ${movedText} (${moved.detail})`)
      })
    ))

  it('counts as not moved the one of two criteria that differ by a line break that splitOff did not return', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const twins = ['Keeps the totals\nin cents', 'Keeps the totals in cents']
        const [broken = '', flat = ''] = twins

        const { run, opened } = yield* building({
          answered: twins.map(criterion => ({ criterion, status: 'split', detail: 'moved' })),
          entries: [{ criteria: twins, body: 'Cents.' }],
          filing: () => filed({ criteria: [broken] })
        })

        expect(output(run).unsettled).toContain(`Criterion not met: ${flat} (moved)`)
        expect(output(run).unsettled.filter(item => item.includes(broken))).toEqual([])
        expect(reviewInput(run)).toMatchObject({ unsplitCriteria: [flat] })
        expect(opened[0]?.body).toContain(`${broken}: split off to KIT-9`)
      })
    ))

  it('continuing a ChangeRequest with an earlier split, tells the implementer what moved and counts none of it, also with no key', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const taskSplit = [{ criteria: [movedText], taskId: 'task-split', taskKey: 'KIT-9' }, { criteria: ['Mails'] }]

        const reported: string[] = []

        const { run, requests } = yield* building({
          activities: {
            comment: {
              run: (request: { readonly body: string }) => Effect.sync(() => void reported.push(request.body))
            }
          },
          context: {
            continuing: {
              changeRequestId: 'cr-1',
              number: '7',
              url: 'https://code.example/acme/app/pull/7',
              branch: 'kitman/KIT-2/run-1',
              targetBranch: 'main',
              lastRunId: 'run-1',
              lastRunStatus: 'failed'
            }
          },
          input: { taskId: 'task-1', outcome: 'feature', land: false, changeRequestId: 'cr-1', taskSplit },
          answered: [kept, moved, { criterion: 'Mails', status: 'met', detail: 'built anyway' }],
          entries: undefined
        })

        expect(promptOf(run)).not.toContain(asks)
        expect(promptOf(run)).toContain(`- ${movedText} (KIT-9)`)
        expect(promptOf(run)).toContain('- Mails (another Task)')
        expect(requests).toEqual([])
        expect(output(run)).toMatchObject({ unsettled: [], split: taskSplit })
        expect(reported[0]).toContain('Mails: split off to another Task')
        expect(reported[0]).toContain(`${movedText}: split off to KIT-9`)
        expect(listsOf(reviewInput(run))).not.toContain('Mails')
      })
    ))

  it('neither files nor reports a split when the implementer gives none', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { run, requests } = yield* building({ answered: [kept], entries: undefined })

        expect(requests).toEqual([])
        expect(output(run)).not.toHaveProperty('split')
        expect(output(run).settled).toBe(true)
      })
    ))

  it('leaves out a criterion splitOff dropped, which the Task no longer lists, and holds one no entry names', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const dropped = { criterion: 'Faxes the totals', status: 'split', detail: 'moved' }
        const unnamed = { criterion: 'Posts the totals', status: 'split', detail: 'moved too' }
        const criteriaNow = (...criteria: readonly string[]) => ({ acceptanceCriteria: criteria })
        const now = criteriaNow(kept.criterion, movedText, unnamed.criterion)

        const { run, opened } = yield* building({
          answered: [kept, moved, dropped, unnamed],
          entries: [{ criteria: [movedText, dropped.criterion], body: 'Send the totals.' }],
          filing: request =>
            Effect.succeed({
              taskId: 'task-split',
              taskKey: 'KIT-9',
              created: true,
              pickup: true,
              criteria: request.criteria.filter(criterion => criterion !== dropped.criterion),
              dropped: [dropped.criterion]
            }),
          hostSteps: {
            'criteria:start': criteriaNow(kept.criterion, movedText, dropped.criterion, unnamed.criterion),
            'rallied/reviewed/criteria': now,
            'currentCriteria/read': now,
            'rallied#2/reviewed/criteria': now,
            'currentCriteria#2/read': now
          },
          outputs: {
            'reanswered/reanswer': { criteria: [kept, moved, unnamed] },
            'rallied#2/reviewed/sync': upToDate
          },
          verifications: { 'rallied/reviewed/verify': passing('r1'), 'rallied#2/reviewed/verify': passing('r1') },
          children: { 'rallied/reviewed/review': review([]), 'rallied#2/reviewed/review': review([]) }
        })

        const result = output(run)

        expect(result.split).toEqual([{ criteria: [movedText], taskId: 'task-split', taskKey: 'KIT-9' }])
        expect(result.unsettled).toContain(`Criterion not met: ${unnamed.criterion} (${unnamed.detail})`)
        expect(JSON.stringify(result.unsettled)).not.toContain(dropped.criterion)

        for (const child of run.childLaunches) expect(listsOf(child.input)).not.toContain(dropped.criterion)

        expect(opened[0]?.body).not.toContain(dropped.criterion)
      })
    ))
})

describe('Loop round numbering in Build (KIT-815)', () => {
  const blocker = merged('blocker', 'src/cache.ts', 4, 'The key ignores the locale')
  const words = { words: 'Cache sessions per locale', land: false }
  const upToDate = { status: 'up_to_date', base: 'a'.repeat(40) } as const
  const synced = { 'rallied/reviewed/sync': upToDate, 'rallied/reviewed#2/sync': upToDate }

  it('numbers implementation as 1, first review as 1, fix as 2, and second review as 2', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: words,
          outputs: { ...synced, 'implemented/implement': implemented, 'rallied/fixed/fix': fixed() },
          verifications: {
            'rallied/reviewed/verify': passing('r1'),
            'rallied/reviewed#2/verify': passing('r2')
          },
          children: {
            'rallied/reviewed/review': review([blocker]),
            'rallied/reviewed#2/review': review([])
          },
          activities
        })

        expect(run.agentLaunches.find(launch => launch.step === 'implemented/implement')?.round).toBe(1)
        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
          round: 1
        })
        expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.round).toBe(2)
        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed#2/review')?.input).toMatchObject({
          round: 2
        })
      })
    ))

  it('continues round numbering when Build rallies again after re-judging criteria', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const kept = { criterion: 'Keeps the totals', status: 'met' as const, detail: 'tested' }
        const added = { criterion: 'Shows the currency', status: 'met' as const, detail: 'tested' }
        const both = { acceptanceCriteria: [kept.criterion, added.criterion] }
        const firstOnly = { acceptanceCriteria: [kept.criterion] }
        const { activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1', outcome: 'feature', land: false, maxRounds: 2 },
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, criteria: [kept] },
            'rallied/fixed/fix': fixed(),
            'reanswered/reanswer': { criteria: [kept, added] },
            'rallied#2/reviewed/sync': upToDate
          },
          hostSteps: {
            'criteria:start': firstOnly,
            'rallied/reviewed/criteria': firstOnly,
            'rallied/reviewed#2/criteria': firstOnly,
            'currentCriteria/read': both,
            'rallied#2/reviewed/criteria': both,
            'currentCriteria#2/read': both
          },
          verifications: {
            'rallied/reviewed/verify': passing('r1'),
            'rallied/reviewed#2/verify': passing('r2'),
            'rallied#2/reviewed/verify': passing('r2')
          },
          children: {
            'rallied/reviewed/review': review([blocker]),
            'rallied/reviewed#2/review': review([]),
            'rallied#2/reviewed/review': review([])
          },
          activities
        })

        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
          round: 1
        })
        expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.round).toBe(2)
        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed#2/review')?.input).toMatchObject({
          round: 2
        })
        expect(run.childLaunches.find(child => child.step === 'rallied#2/reviewed/review')?.input).toMatchObject({
          round: 3
        })
      })
    ))

  it('does not collide with round 2 when Build re-judges after SameEvidence at iteration 2', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const kept = { criterion: 'Keeps the totals', status: 'met' as const, detail: 'tested' }
        const added = { criterion: 'Shows the currency', status: 'met' as const, detail: 'tested' }
        const both = { acceptanceCriteria: [kept.criterion, added.criterion] }
        const firstOnly = { acceptanceCriteria: [kept.criterion] }
        const { activities } = host()

        const run = yield* testLoop(build, {
          context: buildContext,
          input: { taskId: 'task-1', outcome: 'feature', land: false, maxRounds: 2 },
          outputs: {
            ...synced,
            'implemented/implement': { ...implemented, criteria: [kept] },
            'rallied/fixed/fix': fixed(),
            'reanswered/reanswer': { criteria: [kept, added] },
            'rallied#2/reviewed/sync': upToDate
          },
          hostSteps: {
            'criteria:start': firstOnly,
            'rallied/reviewed/criteria': firstOnly,
            'currentCriteria/read': both,
            'rallied#2/reviewed/criteria': both,
            'currentCriteria#2/read': both
          },
          verifications: {
            'rallied/reviewed/verify': { ...verified('r1', [check('test', 'failed')]), tree: 'tree' },
            'rallied/reviewed#2/verify': { ...verified('r2', [check('test', 'failed')]), tree: 'tree' },
            'rallied#2/reviewed/verify': passing('r2')
          },
          children: {
            'rallied/reviewed/review': review([]),
            'rallied#2/reviewed/review': review([])
          },
          activities
        })

        expect(run.childLaunches.find(child => child.step === 'rallied/reviewed/review')?.input).toMatchObject({
          round: 1
        })
        expect(run.agentLaunches.find(launch => launch.step === 'rallied/fixed/fix')?.round).toBe(2)
        expect(run.childLaunches.find(child => child.step === 'rallied#2/reviewed/review')?.input).toMatchObject({
          round: 3
        })
      })
    ))
})
