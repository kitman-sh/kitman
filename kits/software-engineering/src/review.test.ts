import { describe, expect, it } from 'bun:test'
import {
  defineLoop,
  loopManifest,
  mergeFindings,
  scriptedFailure,
  StepFailed,
  testLoop,
  type Finding,
  type MergedFinding
} from '@kitman-sh/sdk/loop'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { TestClock } from 'effect/testing'
import { validateAgentOutput } from '@kitman/core'
import { toJsonObject } from '@kitman/core/runtime-type'
import * as kit from '../kitman.config'
import { loops, reviewSeats, ReviewSeats } from '../kitman.config'
import review, {
  Built,
  Checked,
  checked,
  Done,
  earlierFindingsOutputSchema,
  Fixed,
  followedUp,
  groundedSeat,
  judged,
  Posted,
  Ranged,
  ranged,
  ReviewBaseUnpinned,
  ReviewDiffEmpty,
  Reviewed,
  ReviewSeat,
  ReviewTargetMissing,
  seated,
  SeatOutput
} from './review'
import { scopeFindings } from './change-request-body'

/** A rule a repository file states, which lets a blocker or major block. */
const based = { basis: 'rule', cites: 'AGENTS.md: keep it correct' } as const

/** The record a Review given `taskCriteria` sets when its scope seat judged them on the head `range` names. */
const judgedOn = (criteria: readonly string[], head = testedHead) => ({ judged: { head, criteria } })

const finding = (severity: Finding['severity'], file: string, line: number, detail: string) => ({
  severity,
  file,
  line,
  detail,
  ...(severity === 'minor' ? undefined : based)
})

const range = { base: 'main', head: 'feature' }

const mainCommit = 'a'.repeat(40)

const featureCommit = 'f'.repeat(40)

/** The head `testLoop` resolves `range`'s head to when a test names no commits. */
const testedHead = 'e4ba733dab8a7d378a150ccdb9092cb33e9970c9'

/** The commits `range` names, as the Runner resolves them. */
const commits = { main: mainCommit, feature: featureCommit }

const quiet = { summary: 'Nothing to fix.', findings: [] }

/** The two reviewers' outputs, quiet unless given. */
const panel = (seats: { readonly code?: Schema.Json; readonly quality?: Schema.Json } = {}) => ({
  'seated[code-review]/review': seats.code ?? quiet,
  'seated[quality]/review': seats.quality ?? quiet
})

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Review failed: ${String(result.cause)}`)

  return result.value
}

/** Advances `TestClock` hour by hour until `effect` finishes so `unanswered` rules apply. */
const timed = <A, E>(effect: Effect.Effect<A, E>, hours = 5) =>
  Effect.gen(function* () {
    const running = yield* Effect.forkChild(effect)

    for (let hour = 0; hour < hours && running.pollUnsafe() === undefined; hour++) {
      yield* Effect.provideService(Effect.sleep(1), Clock.Clock, Clock.Clock.defaultValue())
      yield* TestClock.adjust('1 hour')
    }

    const done = running.pollUnsafe()

    if (done !== undefined) return yield* done

    return yield* Fiber.interrupt(running).pipe(
      Effect.andThen(Effect.die(new Error(`Review test did not settle within ${hours} hours`)))
    )
  }).pipe(Effect.provide(TestClock.layer()))

const runReview = <In, Out, E>(
  loop: Parameters<typeof testLoop<In, Out, E>>[0],
  script: Parameters<typeof testLoop<In, Out, E>>[1]
) => timed(testLoop(loop, script))

/** An `artifact` that keeps each text it is asked to store. */
const storing = (texts: string[]) => ({
  run: (request: { readonly title: string; readonly text: string }) =>
    Effect.sync(() => void texts.push(request.text)).pipe(Effect.as({ artifactId: request.title }))
})

const earlier: MergedFinding = {
  id: 'src/cache.ts:40',
  severity: 'blocker',
  file: 'src/cache.ts',
  line: 40,
  detail: 'The key ignores the locale',
  ...based,
  seats: ['correctness']
}

describe('review', () => {
  it('declares the review role, whose fields its Input and Output carry', async () => {
    expect(await Effect.runPromise(loopManifest(review))).toMatchObject({ id: 'review', role: 'review' })
  })

  it('a clean change has no findings and nothing blocking, from two reviewers each following its skill', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, { input: range, outputs: panel() })

        expect(value(run.result)).toEqual({
          summary: 'No findings: nothing stands in the way of merging.',
          findings: [],
          followUps: [],
          verdicts: [],
          blocking: false,
          artifactId: 'Review findings'
        })
        expect(run.agentLaunches.map(launch => launch.step).toSorted()).toEqual([
          'seated[code-review]/review',
          'seated[quality]/review'
        ])

        const prompt = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt
        expect(run.agentLaunches.every(launch => launch.prompt.startsWith('You are one of two reviewers. '))).toBe(true)
        expect(run.agentLaunches.every(launch => !Object.hasOwn(launch, 'round'))).toBe(true)
        expect(prompt('seated[code-review]/review')).toContain('Follow your `code-review` skill')
        expect(prompt('seated[quality]/review')).toContain('Follow your `code-review-and-quality` skill')
        // Each seat launches the Agent that lists its skill.
        expect(run.agentLaunches.map(launch => launch.agent).toSorted()).toEqual(['code-reviewer', 'quality-reviewer'])
      })
    ))

  it('passes round to every seat agent Step when declared', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(review, { input: { ...range, round: 2 }, outputs: panel() })

        expect(Object.fromEntries(run.agentLaunches.map(launch => [launch.step, launch.round]))).toEqual({
          'seated[code-review]/review': 2,
          'seated[quality]/review': 2
        })
      })
    ))

  it("never says it can merge when blocking, whatever a seat's own sentence says", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        // As in KIT-231: one seat raises only a minor and says it can merge, the other a major on the same line.
        const run = yield* runReview(review, {
          input: range,
          outputs: panel({
            code: { summary: 'Can merge with a small nit.', findings: [finding('minor', 'src/x.ts', 1, 'Nit')] },
            quality: { summary: 'Unsafe.', findings: [finding('major', 'src/x.ts', 1, 'Unsafe parse')] }
          })
        })

        expect(value(run.result)).toMatchObject({ summary: 'Blocking: fix src/x.ts:1 before merging.', blocking: true })
      })
    ))

  it('leads a Review with only minor findings with Can merge, and one whose scope is unmet with Not ready', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const minor = { summary: 'Can merge.', findings: [finding('minor', 'src/x.ts', 1, 'Nit')] }
        const run = yield* runReview(review, { input: range, outputs: panel({ code: minor }) })

        expect(value(run.result).summary).toBe('Can merge: nothing blocks it. Can merge. Nothing to fix.')

        const unmet = yield* runReview(review, {
          input: { ...range, taskCriteria: ['Add the flag'] },
          outputs: panel({ code: { ...minor, scope: { met: false, unmet: ['Add the flag'] } } })
        })

        expect(value(unmet.result).summary).toBe('Not ready: the change does not yet do what was asked.')
      })
    ))

  it('does not carry a blocker whose rebuttal every verdict accepted, and keeps one nobody rebutted', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const outputs = panel({ code: { ...quiet, verdicts: [{ findingId: earlier.id, accepted: true }] } })

        const run = yield* runReview(review, {
          input: {
            ...range,
            earlier: [earlier],
            rebuttals: [{ findingId: earlier.id, reason: 'The locale is fixed' }]
          },
          outputs
        })

        expect(value(run.result)).toMatchObject({ blocking: false, findings: [], followUps: [] })

        // A verdict on a finding nobody rebutted withdraws nothing.
        const stray = yield* runReview(review, { input: { ...range, earlier: [earlier] }, outputs })

        expect(value(stray.result)).toMatchObject({ blocking: true })
      })
    ))

  it('carries a rebutted blocker no verdict answered', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, {
          input: {
            ...range,
            earlier: [earlier],
            rebuttals: [{ findingId: earlier.id, reason: 'The locale is fixed' }]
          },
          outputs: panel({ code: quiet, quality: quiet })
        })

        expect(value(run.result)).toMatchObject({ blocking: true, findings: [{ id: earlier.id }] })
      })
    ))

  it('says Not ready when checks fail on the head, even with only minor findings', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, {
          input: { ...range, failing: ['platform:quality'] },
          outputs: panel({ code: { summary: 'Can merge.', findings: [finding('minor', 'src/x.ts', 1, 'Nit')] } })
        })

        expect(value(run.result).summary).toBe('Not ready: platform:quality fails on this head.')
      })
    ))

  it("writes one review: each reviewer's summary first, the same finding said once", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const stored: unknown[] = []

        const run = yield* runReview(review, {
          input: range,
          outputs: {
            ...panel({
              code: {
                summary: 'Unchecked input reaches the handler.',
                findings: [finding('major', 'src/api.ts', 12, 'Unchecked input')]
              },
              quality: {
                summary: 'Fix it before merging.',
                findings: [
                  finding('minor', 'src/api.ts', 12, 'Parse at the boundary'),
                  finding('minor', 'src/util.ts', 3, 'Rename this')
                ]
              }
            })
          },
          activities: {
            artifact: {
              run: request => Effect.sync(() => void stored.push(request)).pipe(Effect.as({ artifactId: 'a1' }))
            }
          }
        })

        const reviewed = value(run.result)

        expect(reviewed.summary).toBe('Blocking: fix src/api.ts:12 before merging.')
        expect(reviewed.findings).toEqual([
          {
            id: 'src/api.ts:12',
            severity: 'major',
            file: 'src/api.ts',
            line: 12,
            detail: 'Unchecked input',
            ...based,
            seats: ['code-review', 'quality'],
            blockingSeats: ['code-review']
          },
          {
            id: 'src/util.ts:3',
            severity: 'minor',
            file: 'src/util.ts',
            line: 3,
            detail: 'Rename this',
            seats: ['quality']
          }
        ])
        expect(stored).toMatchObject([
          {
            kind: 'review-findings',
            text: expect.stringMatching(/^\*\*Kitman review\.\*\* Blocking: fix src\/api\.ts:12/)
          }
        ])
      })
    ))

  it('follows up an earlier review: each finding fixed, changed or still there, its id kept, only new ones added', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const moved = { ...earlier, id: 'src/session.ts:9', file: 'src/session.ts', line: 9, detail: 'No expiry' }

        const run = yield* runReview(review, {
          input: { ...range, earlier: [earlier, moved] },
          outputs: {
            ...panel({
              code: {
                ...quiet,
                // Re-reported at a new line, which must not mint a second id for it.
                findings: [
                  finding('blocker', 'src/cache.ts', 40, 'Still ignores the locale'),
                  finding('minor', 'src/new.ts', 1, 'Missing test')
                ],
                followUps: [
                  { id: 'src/cache.ts:40', status: 'changed' },
                  { id: 'src/session.ts:9', status: 'fixed' }
                ]
              }
            })
          }
        })

        const reviewed = value(run.result)

        expect(reviewed.followUps).toEqual([
          { id: 'src/cache.ts:40', status: 'changed' },
          { id: 'src/session.ts:9', status: 'fixed' }
        ])
        expect(reviewed.findings.map(entry => entry.id)).toEqual(['src/cache.ts:40', 'src/new.ts:1'])
        expect(reviewed.findings[0]).toEqual(earlier)
        expect(reviewed.blocking).toBe(true)
        expect(run.agentLaunches[0]?.prompt).toContain('- src/cache.ts:40 (blocker): The key ignores the locale')
      })
    ))

  it('asks each reviewer for one exhaustive pass: every caller and input of each changed rule, every finding now', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, { input: range, outputs: panel() })

        for (const launch of run.agentLaunches) {
          expect(launch.prompt).toContain('trace it through every caller and every input it can get')
          expect(launch.prompt).toContain(
            'each kind of actor, each visibility, Team and Mission scope, and ids the caller gives'
          )
          expect(launch.prompt).toContain('Report every finding of every severity in this one pass')
          expect(launch.prompt).toContain('`rule`')
          expect(launch.prompt).toContain('`checked`')
          expect(launch.prompt).not.toContain('outsideFix')
        }
      })
    ))

  it("has each reviewer name a changed task-runner or toolchain file as a change to the repository's own gate", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, { input: range, outputs: panel() })

        for (const launch of run.agentLaunches) {
          expect(launch.prompt).toContain('Gate change:')

          for (const file of ['mise.toml', 'justfile', 'Makefile', '`scripts` of a package.json', '.devcontainer/'])
            expect(launch.prompt).toContain(file)
        }
      })
    ))

  it('groups the findings by the rule they break, each naming the sibling cases checked and found fine', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const visibility = 'Only a member reads a private Project'

        const run = yield* runReview(review, {
          input: range,
          outputs: panel({
            code: {
              summary: 'Two gaps in one rule.',
              findings: [
                {
                  ...finding('blocker', 'src/project.ts', 10, 'A non-member reads the private Project'),
                  rule: visibility,
                  checked: ['a public Project', 'a member']
                },
                { ...finding('major', 'src/util.ts', 3, 'Retries forever'), rule: 'Every retry is bounded' },
                {
                  ...finding('minor', 'src/activity.ts', 7, 'Activity shows the private Project'),
                  rule: visibility,
                  checked: []
                }
              ]
            }
          })
        })

        expect(value(run.result).findings.map(entry => [entry.id, entry.detail])).toEqual([
          [
            'src/project.ts:10',
            `[${visibility}] A non-member reads the private Project Checked and fine: a public Project; a member.`
          ],
          ['src/activity.ts:7', `[${visibility}] Activity shows the private Project`],
          ['src/util.ts:3', '[Every retry is bounded] Retries forever']
        ])
      })
    ))

  it('keeps the first seat’s rule and every seat’s checked cases for a line, whichever seat’s detail the merge keeps', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const visibility = 'Only a member reads a private Project'

        const run = yield* runReview(review, {
          input: range,
          outputs: panel({
            code: {
              ...quiet,
              findings: [
                {
                  ...finding('major', 'src/project.ts', 10, 'A non-member reads it'),
                  rule: visibility,
                  checked: ['a public Project']
                },
                { ...finding('major', 'src/activity.ts', 7, 'Activity shows it'), rule: visibility }
              ]
            },
            quality: {
              ...quiet,
              findings: [
                finding('blocker', 'src/project.ts', 10, 'A guest reads it'),
                { ...finding('minor', 'src/project.ts', 10, 'Same'), rule: 'Another wording', checked: ['a member'] },
                finding('blocker', 'src/other.ts', 1, 'Unrelated')
              ]
            }
          })
        })

        expect(value(run.result).findings.map(entry => [entry.id, entry.detail])).toEqual([
          ['src/project.ts:10', `[${visibility}] A guest reads it Checked and fine: a public Project; a member.`],
          ['src/activity.ts:7', `[${visibility}] Activity shows it`],
          ['src/other.ts:1', 'Unrelated']
        ])
      })
    ))

  describe('in a later round, after a fix', () => {
    const later = { ...range, earlier: [earlier], reviewed: 'reviewed-head' }

    const unmetScope = { met: false, unmet: ['Users can pick a locale'] }

    it('runs both seats on the whole change in round 1, and only the code-review seat after it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const first = yield* runReview(review, { input: range, commits, outputs: panel() })

          expect(first.agentLaunches.map(launch => launch.step).toSorted()).toEqual([
            'seated[code-review]/review',
            'seated[quality]/review'
          ])

          for (const launch of first.agentLaunches)
            expect(launch.prompt).toContain(`\`git diff ${mainCommit}...${featureCommit}\``)

          for (const input of [
            later,
            { ...range, earlier: [earlier], reviewed: 'second-head' },
            { ...range, earlier: [earlier] },
            { ...range, reviewed: 'reviewed-head' },
            { ...later, files: ['src/a.ts'] },
            { ...later, approved: 'approved-head' }
          ]) {
            const run = yield* runReview(review, { input, commits, outputs: panel() })

            expect(run.agentLaunches.map(launch => launch.agent)).toEqual(['code-reviewer'])
            expect(run.agentLaunches[0]?.prompt).toContain('You are the only reviewer of this round')
          }

          const empty = yield* runReview(review, { input: { ...range, earlier: [] }, commits, outputs: panel() })

          expect(empty.agentLaunches).toHaveLength(2)
        })
      ))

    it("asks for the fix and both seats' open findings, not the whole change, and anything else only as a blocker", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const quality: MergedFinding = {
            id: 'src/session.ts:9',
            severity: 'major',
            file: 'src/session.ts',
            line: 9,
            detail: 'No expiry',
            seats: ['quality']
          }

          const run = yield* runReview(review, {
            input: { ...later, earlier: [{ ...earlier, seats: ['code-review'] }, quality] },
            commits,
            outputs: panel()
          })

          const prompt = run.agentLaunches[0]?.prompt

          expect(prompt).toContain(`Review the fix, \`git diff reviewed-head..${featureCommit}\``)
          expect(prompt).toContain('You may read any other code')
          expect(prompt).toContain('- src/cache.ts:40 (blocker): The key ignores the locale')
          expect(prompt).toContain('- src/session.ts:9 (major): No expiry')
          expect(prompt).toContain(
            'Raise a new problem outside the fix and the code it touches only if it is a blocker'
          )
          expect(prompt).toContain('`outsideFix`')
          expect(prompt).toContain('The commits merging the target branch brought in are not the fix')
          expect(prompt).not.toContain(mainCommit)
          expect(prompt).not.toContain('the change adds or alters')
        })
      ))

    it('keeps the files a merge settled and code approved before apart, naming no whole-change diff', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const merged = yield* runReview(review, {
            input: { ...later, files: ['src/a.ts', 'src/b.ts'], since: 'synced-head' },
            commits,
            outputs: panel({ code: { ...quiet, scope: unmetScope } })
          })

          const prompt = merged.agentLaunches[0]?.prompt

          expect(prompt).toContain(`\`git diff reviewed-head..${featureCommit}\``)
          expect(prompt).toContain('- src/a.ts\n- src/b.ts')
          expect(prompt).not.toContain(mainCommit)
          expect(prompt).not.toContain('judge its scope')
          expect(value(merged.result)).not.toHaveProperty('scope')

          const delta = yield* runReview(review, {
            input: { ...later, approved: 'approved-head' },
            commits,
            outputs: panel({
              code: {
                ...quiet,
                findings: [{ ...finding('blocker', 'src/old.ts', 10, 'Unsafe parse'), approvedCode: true }],
                followUps: [{ id: earlier.id, status: 'fixed' }]
              }
            })
          })

          expect(delta.agentLaunches[0]?.prompt).toContain('approved at approved-head')
          expect(delta.agentLaunches[0]?.prompt).toContain('`approvedCode`')
          expect(delta.agentLaunches[0]?.prompt).not.toContain(mainCommit)
          expect(value(delta.result)).toMatchObject({ blocking: false, approvedFindings: [{ id: 'src/old.ts:10' }] })
        })
      ))

    it('reviews the files’ fix since the given revision when no reviewed head is known', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { ...range, earlier: [earlier], files: ['src/a.ts'], since: 'synced-head' },
            commits,
            outputs: panel()
          })

          expect(run.agentLaunches[0]?.prompt).toContain(`\`git diff synced-head..${featureCommit}\``)
        })
      ))

    it('names what to fetch for a ChangeRequest’s fix, without its whole change', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-1', earlier: [earlier], reviewed: 'reviewed-head' },
            commits: { 'origin/main': mainCommit },
            outputs: panel(),
            activities: {
              changeRequestRead: {
                pipeline: () =>
                  Effect.succeed({
                    head: 'head',
                    status: 'success' as const,
                    source: 'forge' as const,
                    jobs: [],
                    sourceBranch: 'fix/locale',
                    targetBranch: 'main'
                  })
              }
            }
          })

          const prompt = run.agentLaunches[0]?.prompt

          expect(run.agentLaunches).toHaveLength(1)
          expect(prompt).toContain(`\`git diff reviewed-head..head\``)
          expect(prompt).toContain('fetch `fix/locale` from `origin`')
          expect(prompt).not.toContain(mainCommit)
        })
      ))

    it('keeps a blocker the quality seat found in round 1 until a later round finds it fixed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const first = yield* runReview(review, {
            input: range,
            outputs: panel({
              quality: { summary: 'Unsafe.', findings: [finding('blocker', 'src/api.ts', 12, 'Unsafe parse')] }
            })
          })

          const found = value(first.result).findings

          const follow = (status: 'still_there' | 'fixed') =>
            runReview(review, {
              input: { ...range, earlier: found, reviewed: 'reviewed-head' },
              outputs: panel({ code: { ...quiet, followUps: [{ id: 'src/api.ts:12', status }] } })
            })

          const second = yield* follow('still_there')

          expect(value(second.result)).toMatchObject({
            blocking: true,
            findings: [{ id: 'src/api.ts:12', severity: 'blocker', seats: ['quality'] }]
          })

          const third = yield* follow('fixed')

          expect(value(third.result)).toMatchObject({ blocking: false, findings: [] })
        })
      ))

    it('judges again what an earlier round found unmet, keeping the rest as judged, until it is met', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const judge = (scope: Schema.Json) =>
            runReview(review, {
              input: {
                ...range,
                earlier: [],
                reviewed: 'reviewed-head',
                scope: unmetScope,
                taskCriteria: ['Users can pick a locale', 'The cache is cleared on sign-out']
              },
              commits,
              outputs: panel({ code: { ...quiet, scope } })
            })

          const still = yield* judge(unmetScope)
          const prompt = still.agentLaunches[0]?.prompt

          expect(prompt).toContain('- Users can pick a locale')
          expect(prompt).toContain('Judge each of these again')
          expect(prompt).not.toContain('each of its Acceptance Criteria')
          expect(value(still.result)).toMatchObject({
            scope: unmetScope,
            summary: 'Not ready: the change does not yet do what was asked.'
          })

          const met = yield* judge({ met: true, unmet: [] })

          expect(value(met.result)).toMatchObject({ scope: { met: true, unmet: [] } })

          const undone = yield* judge({ met: false, unmet: ['The cache is cleared on sign-out'] })

          expect(value(undone.result)).toMatchObject({
            scope: { met: false, unmet: ['The cache is cleared on sign-out'] }
          })
        })
      ))

    it('keeps the earlier scope judgement when the seat leaves it out, and what an answer put out of scope', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const earlierScope = { ...unmetScope, reported: ['Works offline'] }

          const input = {
            ...range,
            reviewed: 'reviewed-head',
            scope: earlierScope,
            taskCriteria: ['Users can pick a locale', 'Works offline']
          }

          const silent = yield* runReview(review, { input, outputs: panel() })

          expect(value(silent.result)).toMatchObject({ scope: earlierScope })

          const unexplainedBefore = yield* runReview(review, {
            input: { ...input, scope: { met: false, unmet: [] } },
            outputs: panel()
          })

          expect(value(unexplainedBefore.result)).toMatchObject({
            scope: { met: false, unmet: [] },
            summary: 'Not ready: the change does not yet do what was asked.'
          })

          const unmetNow = yield* runReview(review, {
            input,
            outputs: panel({ code: { ...quiet, scope: { met: false, unmet: ['Works offline'] } } })
          })

          expect(value(unmetNow.result).scope).toEqual({
            met: false,
            unmet: ['Works offline'],
            ...judgedOn(input.taskCriteria)
          })

          const waived = yield* runReview(review, {
            input,
            outputs: panel({ code: { ...quiet, scope: { met: false, unmet: [], reported: unmetScope.unmet } } })
          })

          expect(value(waived.result)).toMatchObject({
            scope: { met: true, unmet: [], reported: ['Works offline', 'Users can pick a locale'] }
          })

          // Only an answer in this round turns an unexplained unmet judgement into a met one.
          const unexplained = yield* runReview(review, {
            input,
            outputs: panel({ code: { ...quiet, scope: { met: false, unmet: [] } } })
          })

          expect(value(unexplained.result)).toMatchObject({ scope: { met: false } })
        })
      ))

    it('judges the whole scope when no earlier judgement says what is unmet', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const scope of [undefined, { met: false, unmet: [] }]) {
            const run = yield* runReview(review, {
              input: { ...range, reviewed: 'reviewed-head', ...(scope === undefined ? undefined : { scope }) },
              outputs: panel()
            })

            expect(run.agentLaunches[0]?.prompt).toContain('each of its Acceptance Criteria')
          }
        })
      ))

    it('judges only what the fix undoes of a scope the earlier round found met', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { ...range, reviewed: 'reviewed-head', scope: { met: true, unmet: [] } },
            outputs: panel()
          })

          const prompt = run.agentLaunches[0]?.prompt

          expect(prompt).toContain('It found nothing unmet.')
          expect(prompt).toContain('any criterion or part the fix undoes')
          expect(prompt).not.toContain('each of its Acceptance Criteria')
          expect(value(run.result)).toMatchObject({ scope: { met: true, unmet: [] } })
        })
      ))

    it('ignores a scope given to a round 1 review, which judges it whole', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, { input: { ...range, scope: unmetScope }, outputs: panel() })
          const code = run.agentLaunches.find(launch => launch.step === 'seated[code-review]/review')

          expect(code?.prompt).toContain('each of its Acceptance Criteria')
          expect(code?.prompt).not.toContain('Users can pick a locale')
          expect(value(run.result)).not.toHaveProperty('scope')
        })
      ))

    it('keeps a new problem on an earlier finding’s line when it is worse or that finding is fixed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const minor: MergedFinding = { ...earlier, severity: 'minor', detail: 'Name it', seats: ['quality'] }

          const follow = (
            status: 'fixed' | 'still_there',
            severity: Finding['severity'],
            verdicts: readonly { readonly findingId: string; readonly accepted: boolean }[] = []
          ) =>
            Effect.map(
              runReview(review, {
                input: {
                  ...range,
                  reviewed: 'reviewed-head',
                  earlier: [minor],
                  ...(verdicts.length === 0 ? undefined : { rebuttals: [{ findingId: minor.id, reason: 'Clear' }] })
                },
                outputs: panel({
                  code: {
                    ...quiet,
                    findings: [finding(severity, 'src/cache.ts', 40, 'The fix drops the region')],
                    followUps: [{ id: minor.id, status }],
                    verdicts
                  }
                })
              }),
              run => value(run.result)
            )

          expect(yield* follow('fixed', 'blocker')).toMatchObject({
            blocking: true,
            findings: [{ id: minor.id, severity: 'blocker', detail: 'The fix drops the region' }]
          })
          expect((yield* follow('fixed', 'minor')).findings).toMatchObject([{ detail: 'The fix drops the region' }])
          expect((yield* follow('still_there', 'minor')).findings).toEqual([minor])
          expect((yield* follow('still_there', 'major')).findings).toEqual([
            {
              ...minor,
              severity: 'major',
              detail: 'The fix drops the region Still open on this line: Name it',
              seats: ['quality', 'code-review'],
              blockingSeats: ['code-review']
            }
          ])

          // The accepted rebuttal is of the earlier finding, so it does not withdraw the new one.
          const accepted = [{ findingId: minor.id, accepted: true }]

          expect(yield* follow('still_there', 'major', accepted)).toMatchObject({
            blocking: true,
            findings: [{ severity: 'major', detail: 'The fix drops the region' }],
            verdicts: [{ findingId: minor.id, accepted: false }]
          })
          expect((yield* follow('still_there', 'minor', accepted)).findings).toEqual([])
        })
      ))

    it('lands past a new major outside the fix as a minor, but blocks on a blocker there or a major in the fix', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fixedEarlier = { ...quiet, followUps: [{ id: earlier.id, status: 'fixed' }] }
          const outside = { ...finding('major', 'src/team.ts', 5, 'The sole member leaves'), outsideFix: true }

          const run = yield* runReview(review, {
            input: later,
            outputs: panel({ code: { ...fixedEarlier, findings: [outside] } })
          })

          expect(value(run.result)).toMatchObject({
            blocking: false,
            findings: [{ id: 'src/team.ts:5', severity: 'minor' }]
          })

          const blocker = yield* runReview(review, {
            input: later,
            outputs: panel({
              code: {
                ...fixedEarlier,
                findings: [
                  { ...outside, severity: 'blocker' },
                  finding('major', 'src/cache.ts', 41, 'The fix drops the region')
                ]
              }
            })
          })

          expect(value(blocker.result).findings.map(entry => [entry.id, entry.severity])).toEqual([
            ['src/team.ts:5', 'blocker'],
            ['src/cache.ts:41', 'major']
          ])
        })
      ))

    it('reviews the fix after a round that left no code finding open, as when only a check or scope was fixed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const outside = { ...finding('major', 'src/team.ts', 5, 'The sole member leaves'), outsideFix: true }

          const run = yield* runReview(review, {
            input: { ...range, earlier: [], reviewed: 'reviewed-head' },
            commits,
            outputs: panel({ code: { ...quiet, findings: [outside] } })
          })

          for (const launch of run.agentLaunches) {
            expect(launch.prompt).toContain(`the fix, \`git diff reviewed-head..${featureCommit}\``)
            expect(launch.prompt).not.toContain('left these findings open')
          }

          expect(value(run.result)).toMatchObject({
            blocking: false,
            findings: [{ id: 'src/team.ts:5', severity: 'minor' }]
          })
        })
      ))

    it('names no fix diff when it does not know the head the earlier review read', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, { input: { ...range, earlier: [earlier] }, outputs: panel() })

          for (const launch of run.agentLaunches) {
            expect(launch.prompt).toContain(
              'Raise a new problem outside the fix and the code it touches only if it is a blocker'
            )
            expect(launch.prompt).not.toContain('the fix, `git diff')
          }
        })
      ))
  })

  it('keeps a first review’s major as a major, even when a seat says it is outside a fix', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, {
          input: range,
          outputs: panel({
            code: { ...quiet, findings: [{ ...finding('major', 'src/x.ts', 1, 'Bad'), outsideFix: true }] }
          })
        })

        expect(value(run.result)).toMatchObject({ blocking: true, findings: [{ severity: 'major' }] })
      })
    ))

  it('tells each reviewer which checks fail, and keeps them out of its findings', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, { input: { ...range, failing: ['test', 'lint'] }, outputs: panel() })

        expect(run.agentLaunches).toHaveLength(2)

        for (const launch of run.agentLaunches)
          expect(launch.prompt).toContain(
            'These checks fail on this head and are not known to fail on the base: test, lint.'
          )

        expect(value(run.result).failing).toEqual(['test', 'lint'])
      })
    ))

  it('tells each reviewer when the checks still run beside the review', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, { input: { ...range, verifying: true }, outputs: panel() })
        const told = "Kitman runs the repository's checks on this head while you review"

        expect(run.agentLaunches).toHaveLength(2)

        for (const launch of run.agentLaunches) expect(launch.prompt).toContain(told)

        const after = yield* runReview(review, { input: range, outputs: panel() })

        for (const launch of after.agentLaunches) expect(launch.prompt).not.toContain(told)
      })
    ))

  it('tells each reviewer which tests verify never ran, to treat as unverified', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const notRun = ['test skipped 1 new test on the tree t, so verify never ran them: docker.test.ts > waits']
        const run = yield* runReview(review, { input: { ...range, notRun }, outputs: panel() })

        for (const launch of run.agentLaunches) {
          expect(launch.prompt).toContain('Verify never ran these tests')
          expect(launch.prompt).toContain('Treat what they test as unverified, not as passing')
          expect(launch.prompt).toContain(`- ${notRun[0]}`)
        }
      })
    ))

  it('keeps an earlier finding no reviewer answered for as still there', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, {
          input: { ...range, earlier: [earlier] },
          outputs: { ...panel() }
        })

        expect(value(run.result)).toMatchObject({
          findings: [earlier],
          followUps: [{ id: earlier.id, status: 'still_there' }]
        })
      })
    ))

  it('returns findings to the Loop that called it on a revision range, and asks or posts nothing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const posted: string[] = []

        const run = yield* runReview(review, {
          input: range,
          outputs: {
            ...panel({ code: { ...quiet, findings: [finding('blocker', 'src/cache.ts', 40, 'No locale')] } })
          },
          activities: { comment: { run: request => Effect.sync(() => void posted.push(request.body)) } }
        })

        expect(value(run.result)).not.toHaveProperty('next')
        expect(run.steps.map(step => step.kind)).not.toContain('ask')
        expect(posted).toEqual([])
      })
    ))

  describe('on a ChangeRequest', () => {
    const blocked = {
      ...panel({
        code: {
          summary: 'The cache key ignores the locale.',
          findings: [finding('blocker', 'src/cache.ts', 40, 'The key ignores the locale')]
        }
      })
    }

    it("diffs the head against its target branch's commit, pinned when the review starts", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            commits: { 'origin/main': mainCommit },
            outputs: blocked
          })

          expect(run.agentLaunches).toHaveLength(2)

          for (const launch of run.agentLaunches)
            expect(launch.prompt).toContain(`ChangeRequest cr-123 at revision head: \`git diff ${mainCommit}...head\``)
        })
      ))

    it("gives each seat the ChangeRequest's branches, head and rebuttals, so it calls no Kitman MCP tool for them", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: {
              changeRequestId: 'cr-123',
              rebuttals: [{ findingId: 'src/api.ts:12', reason: 'The handler is generated' }]
            },
            commits: { 'origin/main': mainCommit },
            outputs: blocked,
            activities: {
              changeRequestRead: {
                pipeline: () =>
                  Effect.succeed({
                    head: 'head',
                    status: 'success' as const,
                    source: 'forge' as const,
                    jobs: [],
                    sourceBranch: 'fix/cache-key',
                    targetBranch: 'main'
                  })
              }
            }
          })

          expect(run.agentLaunches).toHaveLength(2)

          for (const launch of run.agentLaunches) {
            expect(launch.prompt).toContain('source branch `fix/cache-key`')
            expect(launch.prompt).toContain('target branch `main`')
            expect(launch.prompt).toContain(`\`git diff ${mainCommit}...head\``)
            expect(launch.prompt).toContain('- src/api.ts:12: The handler is generated')
            expect(launch.prompt).not.toContain('kitman.')
          }
        })
      ))

    it('tells each seat to fetch the head when Kitman names no source branch, and still to look nothing up', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            commits: { 'origin/main': mainCommit },
            outputs: blocked,
            activities: {
              changeRequestRead: {
                pipeline: () =>
                  Effect.succeed({
                    head: 'head',
                    status: 'success' as const,
                    source: 'forge' as const,
                    jobs: [],
                    targetBranch: 'main'
                  })
              }
            }
          })

          expect(run.agentLaunches).toHaveLength(2)

          for (const launch of run.agentLaunches) {
            expect(launch.prompt).not.toContain('source branch')
            expect(launch.prompt).toContain('fetch `head` and `main` from `origin`')
            expect(launch.prompt).not.toContain('kitman.')
          }
        })
      ))

    it('fails without asking, passing or judging scope when its head is its target branch, as the diff is empty', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const commit = 'c'.repeat(40)

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            commits: { 'origin/main': commit },
            outputs: panel(),
            activities: {
              changeRequestRead: {
                pipeline: () =>
                  Effect.succeed({
                    head: commit.toUpperCase(),
                    status: 'success' as const,
                    source: 'forge' as const,
                    jobs: [],
                    targetBranch: 'main'
                  })
              }
            }
          })

          expect(Exit.isFailure(run.result) && String(run.result.cause)).toContain(
            `Base and head are both commit ${commit}, so the diff is empty`
          )
          expect(run.agentLaunches).toEqual([])
          expect(run.steps.map(step => step.name)).toEqual(['ranged/head', 'ranged/pin'])
        })
      ))

    it('fails when Kitman does not say which branch it merges into, rather than review a moving base', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: panel(),
            activities: {
              changeRequestRead: {
                pipeline: () =>
                  Effect.succeed({ head: 'head', status: 'success' as const, source: 'forge' as const, jobs: [] })
              }
            }
          })

          expect(Exit.isFailure(run.result) && String(run.result.cause)).toContain('ReviewBaseUnpinned')
          expect(run.agentLaunches).toEqual([])
        })
      ))

    it('asks what next and, unanswered, posts nothing and keeps the review as an artifact', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const posted: string[] = []

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: blocked,
            activities: { comment: { run: request => Effect.sync(() => void posted.push(request.body)) } }
          })

          expect(value(run.result).next).toEqual({ choice: 'Done', detail: 'The review is kept as an artifact' })
          expect(run.questions[0]?.decision?.options?.map(option => option.id)).toEqual([
            'post',
            'fix_here',
            'build_from_it',
            'done'
          ])
          expect(run.questions[0]?.decision?.blocks).toHaveLength(2)
          expect(posted).toEqual([])
        })
      ))

    it.each([
      ['fix_here', 'Fix here', 'followedUp/fix'],
      ['build_from_it', 'Build from it', 'followedUp/build'],
      ['done', 'Done', undefined]
    ] as const)('answers next by option id %s', (optionId, choice, childStep) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: blocked,
            answers: { 'followedUp/next': optionId },
            ...(childStep === undefined
              ? undefined
              : {
                  children: {
                    [childStep]: {
                      changeRequest: { id: 'cr-9', number: '9', url: 'https://code.example/pull/9' },
                      revision: 'r2',
                      tree: 't2',
                      settled: true,
                      unsettled: [],
                      rounds: 1,
                      stopped: 'settled',
                      criteria: [],
                      next: { changeRequestId: 'cr-9' }
                    }
                  }
                })
          })

          expect(value(run.result).next).toMatchObject({ choice })
          expect(run.childLaunches.map(launch => launch.step)).toEqual(childStep === undefined ? [] : [childStep])
        })
      )
    )

    it('posts one summary comment when chosen, and each new finding on its line, even when its Run is resumed', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const posted: {
            readonly changeRequestId: string
            readonly body: string
            readonly summary?: string
            readonly anchors?: readonly { readonly file: string; readonly line: number; readonly body: string }[]
          }[] = []

          const comment = { run: (request: (typeof posted)[number]) => Effect.sync(() => void posted.push(request)) }

          const script = {
            input: { changeRequestId: 'cr-123' },
            outputs: blocked,
            answers: { 'followedUp/next': 'post' },
            activities: { comment }
          }

          const first = yield* runReview(review, script)
          const resumed = yield* runReview(review, { ...script, journal: first.journal })

          expect(resumed.result).toEqual(first.result)
          expect(posted).toEqual([
            {
              changeRequestId: 'cr-123',
              summary: 'kitman-review',
              body: expect.stringContaining('**blocker** `src/cache.ts:40`')
            },
            {
              changeRequestId: 'cr-123',
              body: '',
              anchors: [{ file: 'src/cache.ts', line: 40, body: expect.stringMatching(/^\*\*blocker:\*\* /) }]
            }
          ])
          expect(posted[0]?.body.startsWith('**Kitman review.** Blocking: fix src/cache.ts:40 before merging.')).toBe(
            true
          )
        })
      ))

    it('posts an earlier finding in the summary alone, as the Run that found it anchored it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const posted: { readonly body: string; readonly anchors?: readonly { readonly file: string }[] }[] = []

          yield* runReview(review, {
            input: { changeRequestId: 'cr-123', earlier: [earlier], next: 'Post to the ChangeRequest' },
            outputs: panel({ code: { ...quiet, findings: [finding('minor', 'src/new.ts', 3, 'Rename this')] } }),
            activities: {
              comment: { run: (request: (typeof posted)[number]) => Effect.sync(() => void posted.push(request)) }
            }
          })

          expect(posted[0]?.body).toContain('**blocker** `src/cache.ts:40`')
          expect(posted.flatMap(({ anchors = [] }) => anchors.map(anchor => anchor.file))).toEqual(['src/new.ts'])
        })
      ))

    it('keeps the summary comment when the forge refuses the line comments', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const comment = {
            run: (request: { readonly anchors?: readonly unknown[] }, step: string) =>
              request.anchors === undefined
                ? Effect.void
                : Effect.fail(new StepFailed({ step, reason: 'line 40 is not part of the diff' }))
          }

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: blocked,
            answers: { 'followedUp/next': 'post' },
            activities: { comment }
          })

          expect(value(run.result).next).toEqual({
            choice: 'Post to the ChangeRequest',
            detail: 'Posted the summary; the line comments failed: line 40 is not part of the diff'
          })
        })
      ))

    it('fixes here with a bounded Build on the ChangeRequest, which works its branch', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const scope = { met: false, unmet: ['Users can pick a locale'] }

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123', next: 'Fix here', taskCriteria: ['Users can pick a locale'] },
            outputs: panel({
              code: {
                summary: 'The cache key ignores the locale.',
                findings: [finding('blocker', 'src/cache.ts', 40, 'The key ignores the locale')],
                scope
              }
            }),
            children: {
              'followedUp/fix': {
                changeRequest: { id: 'cr-123', number: '7', url: 'https://code.example/pull/7' },
                revision: 'r2',
                tree: 't2',
                settled: true,
                unsettled: [],
                rounds: 1,
                stopped: 'settled',
                criteria: [],
                next: { changeRequestId: 'cr-123' }
              }
            }
          })

          expect(value(run.result).next).toEqual({ choice: 'Fix here', detail: 'Fixed and pushed' })
          expect(run.childLaunches).toMatchObject([
            {
              step: 'followedUp/fix',
              loop: 'build',
              input: {
                changeRequestId: 'cr-123',
                maxRounds: 2,
                words: expect.stringMatching(/- src\/cache\.ts:40 \(blocker\)[^]*- Users can pick a locale/),
                // Its first review reviews the fix, so a new major beside it does not block.
                reviewed: 'head',
                earlier: [{ id: 'src/cache.ts:40' }],
                scope
              }
            }
          ])
        })
      ))

    const head = 'c0ffee'.padEnd(40, '0')

    /** Records each approval asked for, answering with `answer`. */
    const approvals = (
      answer:
        | { readonly approved: true; readonly reviewId: string }
        | { readonly approved: false; readonly reason: string }
    ) => {
      const asked: { readonly changeRequestId: string; readonly head: string }[] = []

      return {
        asked,
        activities: {
          changeRequestRead: {
            pipeline: () =>
              Effect.succeed({
                head,
                status: 'success' as const,
                source: 'forge' as const,
                jobs: [],
                targetBranch: 'main'
              })
          },
          mergeChangeRequest: {
            approve: (request: { readonly changeRequestId: string; readonly head: string }) =>
              Effect.sync(() => {
                asked.push({ changeRequestId: request.changeRequestId, head: request.head })

                return answer
              })
          }
        }
      }
    }

    it('approves the head its reviewers read when nothing blocks it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const approving = approvals({ approved: true, reviewId: 'review-1' })

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: panel(),
            activities: approving.activities
          })

          expect(approving.asked).toEqual([{ changeRequestId: 'cr-123', head }])
          expect(value(run.result).approval).toEqual({ head, approved: true })
          expect(run.agentLaunches.every(launch => launch.prompt.includes(`at revision ${head}`))).toBe(true)
        })
      ))

    it('approves a head whose only gap is what an answer put out of scope, and reports it in the review', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const approving = approvals({ approved: true, reviewId: 'review-1' })
          const stored: { readonly kind: string; readonly text: string }[] = []

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: panel({
              code: { ...quiet, scope: { met: false, unmet: [], reported: ['The Rune UI, left out by an answer'] } }
            }),
            activities: {
              ...approving.activities,
              artifact: {
                run: request => Effect.sync(() => void stored.push(request)).pipe(Effect.as({ artifactId: 'a1' }))
              }
            }
          })

          const result = value(run.result)

          expect(result.scope).toEqual({ met: true, unmet: [], reported: ['The Rune UI, left out by an answer'] })
          expect(result.summary).not.toContain('Not ready')
          expect(approving.asked).toEqual([{ changeRequestId: 'cr-123', head }])
          expect(result.approval).toEqual({ head, approved: true })
          expect(stored.find(request => request.kind === 'review-findings')?.text).toContain(
            'Out of scope by an answer, so reported, not blocking:\n- The Rune UI, left out by an answer'
          )
        })
      ))

    it('approves nothing with a blocking finding, an unmet scope, a failing check or tests verify never ran', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const blocking = approvals({ approved: true, reviewId: 'review-1' })

          const found = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: blocked,
            activities: blocking.activities
          })

          const unmet = approvals({ approved: true, reviewId: 'review-1' })

          const scoped = yield* runReview(review, {
            input: { changeRequestId: 'cr-123', taskCriteria: ['Criterion B is not done'] },
            outputs: panel({ code: { ...quiet, scope: { met: false, unmet: ['Criterion B is not done'] } } }),
            activities: unmet.activities
          })

          const failing = approvals({ approved: true, reviewId: 'review-1' })

          yield* runReview(review, {
            input: { changeRequestId: 'cr-123', failing: ['unit-tests'] },
            outputs: panel(),
            activities: failing.activities
          })

          const unran = approvals({ approved: true, reviewId: 'review-1' })

          yield* runReview(review, {
            input: { changeRequestId: 'cr-123', notRun: ['test skipped 1 new test'] },
            outputs: panel(),
            activities: unran.activities
          })

          expect([blocking.asked, unmet.asked, failing.asked, unran.asked]).toEqual([[], [], [], []])
          expect(value(found.result)).not.toHaveProperty('approval')
          expect(value(scoped.result)).not.toHaveProperty('approval')
        })
      ))

    it('verifies the head without the whole suite only when the forge must pass its checks before the merge', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const launchesWhen = (forge: { readonly forgeChecksRequired?: boolean }) =>
            Effect.map(
              runReview(review, {
                input: { changeRequestId: 'cr-123' },
                outputs: panel(),
                activities: {
                  ...approvals({ approved: true, reviewId: 'review-1' }).activities,
                  changeRequestRead: {
                    pipeline: ({ forgeChecksRequired }) =>
                      Effect.succeed({
                        head,
                        status: 'success' as const,
                        source: 'forge' as const,
                        jobs: [],
                        targetBranch: 'main',
                        ...(forgeChecksRequired === true ? forge : undefined)
                      })
                  }
                }
              }),
              run => run.verifyLaunches
            )

          const whole = [{ step: 'checked/verify', revision: head }]

          expect(yield* launchesWhen({ forgeChecksRequired: true })).toEqual([
            { step: 'checked/verify', revision: head, tier: 'landing' }
          ])
          expect(yield* launchesWhen({ forgeChecksRequired: false })).toEqual(whole)
          expect(yield* launchesWhen({})).toEqual(whole)
        })
      ))

    it('verifies nothing as the Review a landing calls, which verified the head itself', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { base: 'origin/main', head, deliveredBy: 'cr-123' },
            outputs: panel()
          })

          expect(value(run.result).blocking).toBe(false)
          expect(run.verifyLaunches).toEqual([])
        })
      ))

    it('verifies the head itself, and tells the reviewers and approves nothing when its checks skipped new tests', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const unran = approvals({ approved: true, reviewId: 'review-1' })
          const posted: string[] = []
          const stored: string[] = []

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: panel(),
            answers: { 'followedUp/next': 'post' },
            verifications: {
              'checked/verify': {
                revision: head,
                tree: 't',
                passed: true,
                checks: [
                  {
                    name: 'test',
                    command: 'bun run test',
                    status: 'passed',
                    preExisting: false,
                    durationMs: 1,
                    evidenceId: 'e-1',
                    newNotRun: ['docker.test.ts > waits']
                  }
                ]
              }
            },
            activities: {
              ...unran.activities,
              artifact: storing(stored),
              comment: {
                run: (request: { readonly body: string }) => Effect.sync(() => void posted.push(request.body))
              }
            }
          })

          const unverified = '- test skipped 1 new test on the tree t, so verify never ran them: docker.test.ts > waits'

          expect(unran.asked).toEqual([])
          expect(value(run.result)).not.toHaveProperty('approval')
          // What a person reads on the ChangeRequest does not present them as passing.
          expect(value(run.result)).toMatchObject({
            summary: 'Not ready: verify never ran some of its tests, so they are unverified.'
          })
          expect(stored[0]).toContain(`Verify never ran these tests, so they are unverified:\n${unverified}`)
          expect(posted).toEqual(stored)
          expect(
            run.agentLaunches.every(launch =>
              launch.prompt.includes(
                "Kitman runs the repository's checks on this head while you review, so their results are not in yet"
              )
            )
          ).toBe(true)
        })
      ))

    it('approves nothing, and tells the reviewers, when a check fails on the head and not on the base', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const broken = approvals({ approved: true, reviewId: 'review-1' })

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: panel(),
            verifications: {
              'checked/verify': {
                revision: head,
                tree: 't',
                passed: false,
                checks: [
                  {
                    name: 'unit-tests',
                    command: 'bun run test',
                    status: 'failed',
                    preExisting: false,
                    durationMs: 1,
                    evidenceId: 'e-1'
                  },
                  {
                    name: 'lint',
                    command: 'bun run lint',
                    status: 'failed',
                    preExisting: true,
                    durationMs: 1,
                    evidenceId: 'e-2'
                  }
                ]
              }
            },
            activities: broken.activities
          })

          const output = value(run.result)

          expect(broken.asked).toEqual([])
          expect(output).not.toHaveProperty('approval')
          expect(output.summary).toBe('Not ready: unit-tests fails on this head.')
          // A Run reusing this Review reads that it did not pass, though nothing blocks.
          expect(output).toMatchObject({ blocking: false, failing: ['unit-tests'] })
          expect(
            run.agentLaunches.every(launch =>
              launch.prompt.includes(
                "Kitman runs the repository's checks on this head while you review, so their results are not in yet"
              )
            )
          ).toBe(true)
        })
      ))

    it('approves nothing, and tells the reviewers, when Kitman could not verify the head', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const unverified = approvals({ approved: true, reviewId: 'review-1' })

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: panel(),
            verifications: { 'checked/verify': scriptedFailure('The runner is offline') },
            activities: unverified.activities
          })

          expect(unverified.asked).toEqual([])
          expect(value(run.result)).not.toHaveProperty('approval')
          expect(
            run.agentLaunches.every(launch =>
              launch.prompt.includes(
                "Kitman runs the repository's checks on this head while you review, so their results are not in yet"
              )
            )
          ).toBe(true)
        })
      ))

    it('approves a head when the repository has nothing for verify to run', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const reason of [
            'kitman.config.ts declares no checks; add some to its checks',
            'The repository has no kitman.config.ts and no conventional checks'
          ]) {
            const unverifiable = approvals({ approved: true, reviewId: 'review-1' })

            const run = yield* runReview(review, {
              input: { changeRequestId: 'cr-123' },
              outputs: panel(),
              verifications: { 'checked/verify': scriptedFailure(reason) },
              activities: unverifiable.activities
            })

            expect(value(run.result).approval).toEqual({ head, approved: true })
            expect(run.agentLaunches.some(launch => launch.prompt.includes('could not verify'))).toBe(false)
          }
        })
      ))

    it('reports an approval Kitman refused because its Run wrote the change', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const reason = 'A Run cannot approve its own work: Run b-1 opened this ChangeRequest or pushed to its branch'
          const refusing = approvals({ approved: false, reason })

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123' },
            outputs: panel(),
            activities: refusing.activities
          })

          expect(value(run.result).approval).toEqual({ head, approved: false, reason })
        })
      ))

    it('says why when the fix could not start', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123', next: 'Fix here' },
            outputs: blocked
          })

          expect(value(run.result).next).toMatchObject({ choice: 'Fix here', detail: expect.any(String) })
        })
      ))
  })

  it('carries the reviewers’ verdicts on the implementer’s rebuttals', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, {
          input: { ...range, rebuttals: [{ findingId: 'src/api.ts:12', reason: 'The handler is generated' }] },
          outputs: panel({
            code: { ...quiet, findings: [], verdicts: [{ findingId: 'src/api.ts:12', accepted: true }] },
            quality: { ...quiet, findings: [], verdicts: [{ findingId: 'src/api.ts:12', accepted: false }] }
          })
        })

        expect(value(run.result).verdicts).toEqual([
          { findingId: 'src/api.ts:12', accepted: true },
          { findingId: 'src/api.ts:12', accepted: false }
        ])
      })
    ))

  it('reviews only the named files of a range, and what changed since a revision, judging no scope', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, {
          input: { ...range, files: ['src/a.ts', 'migrations/0042.sql'], since: 'fixed-from' },
          commits,
          outputs: panel({ code: { ...quiet, scope: { met: false, unmet: ['The rest of the Task'] } } })
        })

        for (const launch of run.agentLaunches) {
          expect(launch.prompt).toContain(
            `only these files of the change \`git diff ${mainCommit}...${featureCommit}\` in your checkout; the rest of it was reviewed and approved before:\n- src/a.ts\n- migrations/0042.sql`
          )
          expect(launch.prompt).toContain(
            `Also review all of \`git diff fixed-from..${featureCommit}\`, whichever files it touches.`
          )
          expect(launch.prompt).not.toContain('judge its scope')
        }

        expect(value(run.result)).not.toHaveProperty('scope')
      })
    ))

  describe('of only what changed since an approved head', () => {
    const delta = { ...range, approved: 'approved-head' }

    it('asks each reviewer for that change alone, judging no scope, and says which findings are about it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: delta,
            commits,
            outputs: panel({
              code: {
                summary: 'One problem.',
                findings: [finding('major', 'src/new.ts', 3, 'The retry never stops')],
                scope: { met: false, unmet: ['The rest of the Task'] }
              },
              quality: {
                summary: 'Old code.',
                findings: [{ ...finding('blocker', 'src/old.ts', 10, 'Unsafe parse'), approvedCode: true }]
              }
            })
          })

          for (const launch of run.agentLaunches) {
            expect(launch.prompt).toContain(`\`git diff ${mainCommit}...approved-head\``)
            expect(launch.prompt).toContain(`\`git diff ${mainCommit}...${featureCommit}\``)
            expect(launch.prompt).toContain('approvedCode')
            expect(launch.prompt).not.toContain('judge its scope')
          }

          const result = value(run.result)

          expect(result).not.toHaveProperty('scope')
          expect(result.findings.map(entry => entry.id)).toEqual(['src/new.ts:3'])
          expect(result.approvedFindings?.map(entry => entry.id)).toEqual(['src/old.ts:10'])
          expect(result).toMatchObject({ blocking: true, summary: 'Blocking: fix src/new.ts:3 before merging.' })
        })
      ))

    it('never blocks on a finding about code that was already approved', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const stored: string[] = []

          const run = yield* runReview(review, {
            input: delta,
            outputs: panel({
              quality: {
                summary: 'Old code.',
                findings: [{ ...finding('blocker', 'src/old.ts', 10, 'Unsafe parse'), approvedCode: true }]
              }
            }),
            activities: { artifact: storing(stored) }
          })

          expect(stored[0]).toMatch(
            /\n\nIn code approved before, not blocking:\n- \*\*blocker\*\* `src\/old\.ts:10` .*Unsafe parse/u
          )

          expect(value(run.result)).toMatchObject({
            blocking: false,
            findings: [],
            approvedFindings: [expect.objectContaining({ id: 'src/old.ts:10', severity: 'blocker' })],
            summary: 'No findings in what changed since approved-head: nothing stands in the way of merging.'
          })
        })
      ))
  })

  it('fails when the Input names neither a ChangeRequest nor a revision range', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, { input: { base: 'main' } })

        expect(Exit.isFailure(run.result)).toBe(true)
        expect(run.agentLaunches).toEqual([])
      })
    ))

  describe('of a Task under an epic, given only the epic', () => {
    const epic = {
      taskId: 'task-epic',
      key: 'KIT-1',
      branch: 'feature/KIT-1',
      defaultBranch: 'master',
      subTasksDone: true,
      done: false
    }

    const epicCommits = { 'origin/master': mainCommit, 'origin/feature/KIT-1': featureCommit }

    it("names the epic's branch to fetch for a review of a fix", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { epic, reviewed: 'reviewed-head' },
            commits: epicCommits,
            outputs: panel()
          })

          expect(run.agentLaunches.map(launch => launch.step)).toEqual(['seated[code-review]/review'])
          expect(run.agentLaunches[0]?.prompt).toContain('fetch `feature/KIT-1` from `origin`')
          expect(run.agentLaunches[0]?.prompt).not.toContain(mainCommit)
        })
      ))

    it("reviews the epic's whole change against the default branch, pinned when the review starts", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, { input: { epic }, commits: epicCommits, outputs: panel() })

          value(run.result)
          expect(run.steps.filter(step => step.name === 'ranged/pin')).toHaveLength(1)
          expect(run.agentLaunches).toHaveLength(2)

          for (const launch of run.agentLaunches)
            expect(launch.prompt).toContain(`\`git diff ${mainCommit}...${featureCommit}\``)
        })
      ))

    it('still reviews base and head when they are given with it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { ...range, epic },
            commits: { ...commits, ...epicCommits, main: 'b'.repeat(40), feature: 'e'.repeat(40) },
            outputs: panel()
          })

          for (const launch of run.agentLaunches)
            expect(launch.prompt).toContain(`\`git diff ${'b'.repeat(40)}...${'e'.repeat(40)}\``)
        })
      ))

    it('still reviews the ChangeRequest when one is given with it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123', epic },
            commits: { 'origin/main': mainCommit, 'origin/feature/KIT-1': featureCommit },
            outputs: panel()
          })

          for (const launch of run.agentLaunches)
            expect(launch.prompt).toContain(`ChangeRequest cr-123 at revision head: \`git diff ${mainCommit}...head\``)
        })
      ))
  })

  it('fails without asking or judging scope when base and head are one commit, as the diff is empty', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const commit = 'c'.repeat(40)
        const run = yield* runReview(review, { input: { base: commit, head: commit }, outputs: panel() })

        expect(Exit.isFailure(run.result) && String(run.result.cause)).toContain(
          `Base and head are both commit ${commit}, so the diff is empty`
        )
        expect(run.agentLaunches).toEqual([])
        expect(run.steps.map(step => step.name)).toEqual(['ranged/pin'])
      })
    ))

  it('fails without asking when a branch and a SHA name one commit, comparing the commits rather than the names', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const commit = 'c'.repeat(40)

        for (const input of [
          { base: 'origin/HEAD', head: commit },
          { base: commit, head: 'c'.repeat(12) }
        ]) {
          const run = yield* runReview(review, {
            input,
            commits: { 'origin/HEAD': commit, ['c'.repeat(12)]: commit },
            outputs: panel()
          })

          expect(Exit.isFailure(run.result) && String(run.result.cause)).toContain(
            `Base and head are both commit ${commit}, so the diff is empty`
          )
          expect(run.agentLaunches).toEqual([])
        }
      })
    ))

  it('pins the base once, so every seat diffs the same commits even if the branch moves', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, {
          input: { base: 'origin/main', head: featureCommit },
          commits: { 'origin/main': mainCommit },
          outputs: panel()
        })

        expect(run.steps.filter(step => step.name === 'ranged/pin')).toHaveLength(1)
        expect(run.agentLaunches).toHaveLength(2)

        for (const launch of run.agentLaunches) {
          expect(launch.prompt).toContain(`\`git diff ${mainCommit}...${featureCommit}\``)
          expect(launch.prompt).not.toContain('origin/main')
        }
      })
    ))

  it('fails the Step when the base names no commit, reviewing nothing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, {
          input: { base: 'origin/gone', head: featureCommit },
          commits: { 'origin/gone': null },
          outputs: panel()
        })

        expect(Exit.isFailure(run.result) && String(run.result.cause)).toContain('No commit named origin/gone')
        expect(run.agentLaunches).toEqual([])
      })
    ))

  it('asks only the code-review seat to judge scope, under the Outcome and against the claims, and returns it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const scope = { met: false, unmet: ['Users can pick a locale'] }

        const run = yield* runReview(review, {
          input: {
            ...range,
            outcome: 'feature',
            claims: ['Keyed the cache by locale'],
            taskCriteria: ['Users can pick a locale']
          },
          outputs: panel({ code: { ...quiet, findings: [], scope } })
        })

        expect(value(run.result)).toMatchObject({ scope })

        const prompt = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt ?? ''

        expect(prompt('seated[code-review]/review')).toContain('each of its Acceptance Criteria')
        expect(prompt('seated[code-review]/review')).toContain('The Outcome to prove is feature')
        expect(prompt('seated[code-review]/review')).toContain('- Keyed the cache by locale')
        expect(prompt('seated[quality]/review')).not.toContain('Acceptance Criteria')
      })
    ))

  it('has both seats take what an answer put out of scope as reported, and keeps it out of unmet', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, { input: range, outputs: panel() })

        const prompt = (step: string) => run.agentLaunches.find(launch => launch.step === step)?.prompt ?? ''

        for (const seat of ['seated[code-review]/review', 'seated[quality]/review'])
          expect(prompt(seat)).toContain(
            "What an answer under your brief's Answers so far put out of scope is reported, not missing: do not report it as a finding."
          )
        expect(prompt('seated[code-review]/review')).toContain(
          'is reported, not unmet; list each in `reported`, one line each, unless it is a numbered criterion your brief asks you to judge in `criteria`, and leave it out of `unmet`. Set `met` to true only if the change does all the rest'
        )
      })
    ))

  describe('of a Task with an Out of scope list', () => {
    const taskOutOfScope = ['Password reset', 'SAML']
    const saml = 2

    const outOfScope = (
      severity: Finding['severity'],
      file: string,
      line: number,
      detail: string,
      number: number = saml
    ) => ({ ...finding(severity, file, line, detail), outOfScope: number })

    const prompts = (run: {
      readonly agentLaunches: readonly { readonly step: string; readonly prompt: string }[]
    }) => ({
      code: run.agentLaunches.find(launch => launch.step === 'seated[code-review]/review')?.prompt ?? '',
      quality: run.agentLaunches.find(launch => launch.step === 'seated[quality]/review')?.prompt ?? ''
    })

    const reviewing = (
      seats: Parameters<typeof panel>[0] = {},
      input: { readonly [field: string]: Schema.Json } = { taskOutOfScope }
    ) => runReview(review, { input: { ...range, ...input }, outputs: panel(seats) })

    it('reports a major or minor in an out-of-scope case apart, without blocking', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const stored: { readonly kind: string; readonly text: string; readonly data?: unknown }[] = []

          const run = yield* runReview(review, {
            input: { ...range, taskOutOfScope },
            outputs: panel({
              code: { summary: 'Fine.', findings: [outOfScope('major', 'src/saml.ts', 3, 'Ignores the audience')] },
              quality: { summary: 'Fine.', findings: [outOfScope('minor', 'src/saml.ts', 9, 'Name the constant')] }
            }),
            activities: {
              artifact: {
                run: request => Effect.sync(() => void stored.push(request)).pipe(Effect.as({ artifactId: 'a1' }))
              }
            }
          })

          expect(value(run.result)).toMatchObject({
            summary: 'No findings in scope: nothing stands in the way of merging.',
            blocking: false,
            findings: [],
            outOfScopeFindings: [
              { id: 'src/saml.ts:3', severity: 'major', detail: 'Ignores the audience', item: 'SAML' },
              { id: 'src/saml.ts:9', severity: 'minor' }
            ]
          })
          expect(stored[0]?.text).toContain(
            'In a case the Task lists as Out of scope, so reported, not blocking:\n- **major** `src/saml.ts:3` Ignores the audience (Out of scope: SAML) _(code-review)_'
          )
          expect(stored[0]?.data).toMatchObject({
            findings: [],
            outOfScopeFindings: [{ id: 'src/saml.ts:3', detail: 'Ignores the audience', item: 'SAML' }, {}]
          })
        })
      ))

    it('reports a finding in a case too long for a seat to copy', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const item = `SAML ${'from every identity provider '.repeat(40)}`

          const run = yield* reviewing(
            {
              code: { summary: 'Fine.', findings: [outOfScope('major', 'src/saml.ts', 3, 'Ignores the audience', 1)] }
            },
            { taskOutOfScope: [item] }
          )

          expect(value(run.result)).toMatchObject({
            blocking: false,
            outOfScopeFindings: [{ detail: 'Ignores the audience', item }]
          })
        })
      ))

    it('blocks on a blocker in an out-of-scope case', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* reviewing({
            quality: { summary: 'Unsafe.', findings: [outOfScope('blocker', 'src/saml.ts', 3, 'Logs the password')] }
          })

          expect(value(run.result)).toMatchObject({
            blocking: true,
            summary: 'Blocking: fix src/saml.ts:3 before merging.',
            findings: [{ id: 'src/saml.ts:3', severity: 'blocker' }]
          })
          expect(value(run.result)).not.toHaveProperty('outOfScopeFindings')
        })
      ))

    it('blocks on a line one seat puts out of scope and the other reports as a major in scope', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* reviewing({
            code: { summary: 'Fine.', findings: [outOfScope('major', 'src/login.ts', 3, 'Ignores the audience')] },
            quality: { summary: 'Broken.', findings: [finding('major', 'src/login.ts', 3, 'Skips the password')] }
          })

          expect(value(run.result)).toMatchObject({
            blocking: true,
            findings: [{ id: 'src/login.ts:3', detail: 'Skips the password', seats: ['quality'] }],
            outOfScopeFindings: [{ id: 'src/login.ts:3', seats: ['code-review'] }]
          })
        })
      ))

    it('honours no mark that names no case on the list', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const number of [0, -1, 3]) {
            const run = yield* reviewing(
              {
                code: {
                  summary: 'Broken.',
                  findings: [outOfScope('major', 'src/login.ts', 3, 'Skips the password', number)],
                  scope: { met: false, unmet: [{ part: 'Users can log out', outOfScope: number }] }
                }
              },
              { taskOutOfScope, taskCriteria: ['Users can log out'] }
            )

            expect(value(run.result)).toMatchObject({
              blocking: true,
              findings: [{ id: 'src/login.ts:3', detail: 'Skips the password' }],
              scope: { met: false, unmet: ['Users can log out'] }
            })
            expect(value(run.result)).not.toHaveProperty('outOfScopeFindings')
            expect(value(run.result).scope).not.toHaveProperty('outOfScope')
          }
        })
      ))

    it('approves a head whose only majors and unmet parts are in out-of-scope cases', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const head = 'c0ffee'.padEnd(40, '0')

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123', taskOutOfScope },
            outputs: panel({
              code: {
                summary: 'Fine.',
                findings: [outOfScope('major', 'src/saml.ts', 3, 'Ignores the audience')],
                scope: { met: false, unmet: [{ part: 'Users can sign in', outOfScope: saml }] }
              }
            }),
            activities: {
              changeRequestRead: {
                pipeline: () =>
                  Effect.succeed({
                    head,
                    status: 'success' as const,
                    source: 'forge' as const,
                    jobs: [],
                    targetBranch: 'main'
                  })
              },
              mergeChangeRequest: {
                approve: () => Effect.succeed({ approved: true as const, reviewId: 'review-1' })
              }
            }
          })

          expect(value(run.result).approval).toEqual({ head, approved: true })
        })
      ))

    it('gives a Fix here Build the findings it keeps apart, to keep listing', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123', next: 'Fix here', taskOutOfScope },
            outputs: panel({
              code: {
                summary: 'Broken.',
                findings: [
                  finding('major', 'src/login.ts', 3, 'Skips the password'),
                  outOfScope('major', 'src/saml.ts', 3, 'Ignores the audience')
                ]
              }
            })
          })

          expect(run.childLaunches.find(launch => launch.step === 'followedUp/fix')?.input).toMatchObject({
            earlier: [{ id: 'src/login.ts:3' }],
            outOfScopeFindings: [{ id: 'src/saml.ts:3', item: 'SAML' }]
          })
        })
      ))

    it('keeps each distinct problem in one case on one line apart, under an id of its own, and says a repeat once', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* reviewing({
            code: {
              summary: 'Fine.',
              findings: [
                outOfScope('major', 'src/saml.ts', 3, 'Ignores the audience'),
                outOfScope('minor', 'src/saml.ts', 3, 'Trusts the issuer')
              ]
            },
            quality: {
              summary: 'Fine.',
              findings: [
                outOfScope('minor', 'src/saml.ts', 3, 'Skips the signature'),
                { ...outOfScope('major', 'src/saml.ts', 3, 'Ignores the audience'), checked: ['The issuer'] }
              ]
            }
          })

          const at = { file: 'src/saml.ts', line: 3, item: 'SAML' }

          expect<unknown>(value(run.result).outOfScopeFindings).toEqual([
            {
              ...at,
              id: 'src/saml.ts:3',
              severity: 'major',
              detail: 'Ignores the audience',
              ...based,
              problem: 'Ignores the audience',
              seats: ['code-review', 'quality']
            },
            {
              ...at,
              id: 'src/saml.ts:3 (2)',
              severity: 'minor',
              detail: 'Trusts the issuer',
              problem: 'Trusts the issuer',
              seats: ['code-review']
            },
            {
              ...at,
              id: 'src/saml.ts:3 (3)',
              severity: 'minor',
              detail: 'Skips the signature',
              problem: 'Skips the signature',
              seats: ['quality']
            }
          ])
        })
      ))

    it('keeps a marked major outside a fix at its own severity, as the fix prompt asks', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* reviewing(
            {
              code: {
                summary: 'Fine.',
                findings: [{ ...outOfScope('major', 'src/saml.ts', 3, 'Ignores the audience'), outsideFix: true }]
              }
            },
            { taskOutOfScope, reviewed: 'abc' }
          )

          expect(value(run.result)).toMatchObject({
            blocking: false,
            outOfScopeFindings: [{ id: 'src/saml.ts:3', severity: 'major', item: 'SAML' }]
          })
          expect(prompts(run).code).toContain(
            "A problem in one of the Task's numbered out-of-scope cases is the exception: report it at its real severity, with `outOfScope` set."
          )

          const unlisted = yield* reviewing({}, { reviewed: 'abc' })

          expect(prompts(unlisted).code).toContain('report one that is not as a minor with `outsideFix` set to true')
          expect(prompts(unlisted).code).not.toContain('out-of-scope cases is the exception')
        })
      ))

    it('keeps a marked major in code approved before apart there, at its severity and case, and blocks on a marked blocker there', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const stored: string[] = []

          const approvedReview = (input: { readonly [field: string]: Schema.Json }) =>
            runReview(review, {
              input: { ...range, taskOutOfScope, approved: 'approved-head', ...input },
              outputs: panel({
                code: {
                  summary: 'Old code.',
                  findings: [
                    {
                      ...outOfScope('major', 'src/old.ts', 10, 'Ignores the audience'),
                      approvedCode: true,
                      outsideFix: true
                    },
                    { ...finding('minor', 'src/old.ts', 10, 'Names it badly'), approvedCode: true },
                    { ...outOfScope('blocker', 'src/old.ts', 20, 'Unsafe parse'), approvedCode: true }
                  ]
                }
              }),
              activities: {
                artifact: {
                  run: request =>
                    Effect.sync(() => void stored.push(request.text)).pipe(Effect.as({ artifactId: 'a1' }))
                }
              }
            })

          // A review of a fix demotes no marked major outside it, nor merges it into another finding on its line.
          for (const input of [{}, { reviewed: 'abc' }]) {
            const run = yield* approvedReview(input)

            expect(value(run.result)).toMatchObject({
              blocking: true,
              findings: [{ id: 'src/old.ts:20', severity: 'blocker' }]
            })
            expect(value(run.result).approvedFindings).toEqual([
              expect.objectContaining({ id: 'src/old.ts:10', severity: 'minor', detail: 'Names it badly' }),
              expect.objectContaining({
                id: 'src/old.ts:10 (2)',
                severity: 'major',
                detail: 'Ignores the audience',
                item: 'SAML'
              })
            ])
            expect(value(run.result)).not.toHaveProperty('outOfScopeFindings')
          }

          expect(stored[0]).toContain('`src/old.ts:10 (2)` Ignores the audience (Out of scope: SAML)')
        })
      ))

    it('blocks on a different blocker on the line of an earlier blocker whose rebuttal was accepted, under an id of its own', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const settled = {
            taskOutOfScope,
            earlier: [earlier],
            rebuttals: [{ findingId: earlier.id, reason: 'The locale is fixed' }]
          }

          const verdicts = [{ findingId: earlier.id, accepted: true }]

          for (const mark of [{}, { outOfScope: saml }]) {
            const run = yield* reviewing(
              {
                code: {
                  summary: 'Unsafe.',
                  verdicts,
                  findings: [{ ...finding('blocker', earlier.file, earlier.line, 'Serves another Workspace'), ...mark }]
                }
              },
              settled
            )

            expect(value(run.result)).toMatchObject({
              blocking: true,
              findings: [{ id: `${earlier.id} (2)`, severity: 'blocker', detail: 'Serves another Workspace' }],
              verdicts
            })
          }

          const again = yield* reviewing(
            {
              code: {
                summary: 'Same.',
                verdicts,
                findings: [finding('blocker', earlier.file, earlier.line, earlier.detail)]
              }
            },
            settled
          )

          expect(value(again.result)).toMatchObject({ blocking: false, findings: [] })
        })
      ))

    describe('whose earlier major is still there', () => {
      const major: MergedFinding = { ...earlier, severity: 'major' }
      const stillThere = { id: major.id, status: 'still_there' }
      const marked = { ...quiet, followUps: [{ ...stillThere, outOfScope: saml }] }

      const following = (seats: Parameters<typeof panel>[0], finding: MergedFinding = major) =>
        reviewing(seats, { taskOutOfScope, earlier: [finding] })

      it('reports it apart when the seat puts it out of scope', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* following({ code: marked })

            expect(value(run.result)).toMatchObject({
              blocking: false,
              findings: [],
              followUps: [stillThere],
              outOfScopeFindings: [{ id: major.id, detail: 'The key ignores the locale', item: 'SAML' }]
            })
          })
        ))

      it('blocks on it when the seat puts it in scope, when its mark names no case, or when it is a blocker', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const inScope = yield* following({ code: { ...quiet, followUps: [stillThere] } })
            const unlisted = yield* following({ code: { ...quiet, followUps: [{ ...stillThere, outOfScope: 3 }] } })
            const blocker = yield* following({ code: marked }, earlier)

            for (const run of [inScope, unlisted, blocker]) {
              expect(value(run.result)).toMatchObject({ blocking: true, findings: [{ id: major.id }] })
              expect(value(run.result)).not.toHaveProperty('outOfScopeFindings')
            }
          })
        ))

      it('still blocks on a new problem on its line', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            for (const severity of ['blocker', 'major'] as const) {
              const run = yield* following({
                code: {
                  ...marked,
                  summary: 'Unsafe.',
                  findings: [finding(severity, major.file, major.line, 'Serves one Workspace from another')]
                }
              })

              expect(value(run.result)).toMatchObject({
                blocking: true,
                findings: [
                  { id: major.id, severity, detail: 'Serves one Workspace from another', seats: ['code-review'] }
                ],
                outOfScopeFindings: [{ id: major.id, detail: 'The key ignores the locale', item: 'SAML' }]
              })
            }
          })
        ))

      it('keeps a different out-of-scope problem on its line apart from it, at its own severity', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* following(
              { code: { ...marked, findings: [outOfScope('major', major.file, major.line, 'Drops the session')] } },
              { ...major, severity: 'minor' }
            )

            expect(value(run.result)).toMatchObject({ blocking: false, findings: [] })
            expect<unknown>(value(run.result).outOfScopeFindings).toEqual([
              { ...major, severity: 'minor', item: 'SAML' },
              {
                ...major,
                id: `${major.id} (2)`,
                severity: 'major',
                item: 'SAML',
                detail: 'Drops the session',
                problem: 'Drops the session',
                seats: ['code-review']
              }
            ])
          })
        ))

      it('keeps it open when a worse out-of-scope problem shares its line', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const minor: MergedFinding = { ...major, severity: 'minor' }

            const run = yield* following(
              {
                code: {
                  ...quiet,
                  followUps: [stillThere],
                  findings: [outOfScope('major', major.file, major.line, 'Drops the session')]
                }
              },
              minor
            )

            expect(value(run.result)).toMatchObject({
              blocking: false,
              findings: [minor],
              outOfScopeFindings: [{ id: major.id, detail: 'Drops the session', item: 'SAML' }]
            })
          })
        ))

      it('keeps every other out-of-scope problem on its line, whatever its severity', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            for (const severity of ['major', 'minor'] as const) {
              const another = [outOfScope(severity, major.file, major.line, 'Drops the session')]
              const moved = yield* following({ code: { ...marked, findings: another } })

              expect(value(moved.result)).toMatchObject({
                blocking: false,
                findings: [],
                outOfScopeFindings: [
                  { id: major.id, severity: 'major', detail: 'The key ignores the locale', item: 'SAML' },
                  { id: `${major.id} (2)`, severity, detail: 'Drops the session', item: 'SAML' }
                ]
              })

              for (const open of [major, earlier]) {
                const standing = yield* following(
                  { code: { ...quiet, followUps: [stillThere], findings: another } },
                  open
                )

                expect(value(standing.result)).toMatchObject({
                  blocking: true,
                  findings: [{ id: major.id, detail: major.detail }],
                  outOfScopeFindings: [{ id: major.id, severity, detail: 'Drops the session', item: 'SAML' }]
                })
              }
            }
          })
        ))

      it('does not report it again for a seat that raises it once more', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const same = [outOfScope('major', major.file, major.line, major.detail)]
            const run = yield* following({ code: { ...marked, findings: same } })

            expect(value(run.result).outOfScopeFindings).toEqual([
              expect.objectContaining({ detail: major.detail, item: 'SAML' })
            ])

            const open = yield* following({ code: { ...quiet, followUps: [stillThere], findings: same } })

            expect(value(open.result)).toMatchObject({ blocking: true, findings: [{ id: major.id }] })
            expect(value(open.result)).not.toHaveProperty('outOfScopeFindings')

            const inScope = yield* following({
              code: {
                summary: 'Broken.',
                followUps: [stillThere],
                findings: [finding('major', major.file, major.line, 'The same again')]
              }
            })

            expect(value(inScope.result).findings.map(entry => entry.detail)).toEqual([major.detail])
          })
        ))

      it('reports the same problem apart at its own severity when it is worse than the open finding', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const minor: MergedFinding = { ...major, severity: 'minor' }

            const run = yield* following(
              {
                code: {
                  ...quiet,
                  followUps: [stillThere],
                  findings: [outOfScope('major', major.file, major.line, major.detail)]
                }
              },
              minor
            )

            expect(value(run.result)).toMatchObject({
              blocking: false,
              findings: [minor],
              outOfScopeFindings: [{ id: major.id, severity: 'major', detail: major.detail, item: 'SAML' }]
            })
          })
        ))

      it('refuses a blocker among the findings kept apart', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* reviewing(
              { code: quiet },
              {
                taskOutOfScope,
                outOfScopeFindings: [{ ...major, severity: 'blocker', item: 'SAML' }]
              }
            )

            expect(Exit.isFailure(run.result)).toBe(true)
          })
        ))
    })

    describe('whose earlier finding a fix made worse', () => {
      const minor: MergedFinding = { ...earlier, severity: 'minor' }
      const major: MergedFinding = { ...earlier, severity: 'major' }

      const following = (followUp: Schema.Json, finding: MergedFinding) =>
        reviewing({ code: { ...quiet, followUps: [followUp] } }, { taskOutOfScope, earlier: [finding] })

      it('asks for its severity now, and reports it at that severity', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const blocker = yield* following(
              {
                id: major.id,
                status: 'still_there',
                severity: 'blocker',
                ...based,
                outOfScope: saml
              },
              major
            )

            expect(prompts(blocker).code).toContain('set `severity` on its entry to its severity now')
            expect(value(blocker.result)).toMatchObject({
              blocking: true,
              findings: [{ id: major.id, severity: 'blocker', detail: major.detail }]
            })
            expect(value(blocker.result)).not.toHaveProperty('outOfScopeFindings')

            const apart = yield* following(
              {
                id: minor.id,
                status: 'changed',
                severity: 'major',
                ...based,
                outOfScope: saml
              },
              minor
            )

            expect(value(apart.result)).toMatchObject({
              blocking: false,
              findings: [],
              outOfScopeFindings: [{ id: minor.id, severity: 'major', item: 'SAML' }]
            })

            const inScope = yield* following(
              { id: minor.id, status: 'still_there', severity: 'major', ...based },
              minor
            )

            expect(value(inScope.result)).toMatchObject({
              blocking: true,
              findings: [{ id: minor.id, severity: 'major' }]
            })
          })
        ))

      it('takes a lower severity too, so a mitigated blocker in a listed case is reported apart, and ignores that of a fixed one', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const mitigated = yield* following(
              { id: earlier.id, status: 'changed', severity: 'major', outOfScope: saml },
              earlier
            )

            expect(prompts(mitigated).code).toContain('worse or less bad')
            expect(value(mitigated.result)).toMatchObject({
              blocking: false,
              findings: [],
              outOfScopeFindings: [{ id: earlier.id, severity: 'major', item: 'SAML' }]
            })

            const lowered = yield* following({ id: major.id, status: 'still_there', severity: 'minor' }, major)

            expect(value(lowered.result)).toMatchObject({
              blocking: false,
              findings: [{ severity: 'minor' }]
            })

            const fixed = yield* following({ id: minor.id, status: 'fixed', severity: 'blocker' }, minor)

            expect(value(fixed.result)).toMatchObject({
              blocking: false,
              findings: []
            })
          })
        ))

      it('credits the seat that judged it blocking, not only the seats that raised it', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const raisedByQuality: MergedFinding = { ...minor, seats: ['quality'] }

            const upgraded = yield* following(
              { id: raisedByQuality.id, status: 'still_there', severity: 'blocker', ...based },
              raisedByQuality
            )

            expect(value(upgraded.result).findings).toEqual([
              {
                ...raisedByQuality,
                severity: 'blocker',
                seats: ['quality', 'code-review'],
                blockingSeats: ['code-review']
              }
            ])
          })
        ))
    })

    describe('given a different blocker in a listed case on a line that has one', () => {
      const other = 'Leaks the assertion to the log'

      it('keeps it as its own finding while the earlier one is still open', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* reviewing(
              {
                code: {
                  ...quiet,
                  followUps: [{ id: earlier.id, status: 'still_there' }],
                  findings: [outOfScope('blocker', earlier.file, earlier.line, other)]
                }
              },
              { taskOutOfScope, earlier: [earlier] }
            )

            expect(value(run.result)).toMatchObject({
              blocking: true,
              findings: [
                { id: earlier.id, detail: earlier.detail },
                { id: `${earlier.id} (2)`, severity: 'blocker', detail: other }
              ]
            })

            const again = yield* reviewing(
              {
                code: {
                  ...quiet,
                  followUps: [{ id: earlier.id, status: 'still_there' }],
                  findings: [outOfScope('blocker', earlier.file, earlier.line, earlier.detail)]
                }
              },
              { taskOutOfScope, earlier: [earlier] }
            )

            expect(value(again.result).findings).toEqual([earlier])
          })
        ))

      it('keeps both when one seat gives two on one line in a first review', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* reviewing({
              code: {
                summary: 'Unsafe.',
                findings: [
                  outOfScope('blocker', 'src/saml.ts', 3, 'Accepts unsigned assertions'),
                  outOfScope('blocker', 'src/saml.ts', 3, other)
                ]
              }
            })

            expect(value(run.result)).toMatchObject({
              blocking: true,
              findings: [
                { id: 'src/saml.ts:3', detail: 'Accepts unsigned assertions' },
                {
                  id: 'src/saml.ts:3 (2)',
                  detail: other,
                  seats: ['code-review']
                }
              ]
            })
          })
        ))

      it("takes one the seat marks in no case as said again, and keeps a seat's own second in a first review", () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const unmarked = yield* reviewing(
              {
                code: {
                  ...quiet,
                  followUps: [{ id: earlier.id, status: 'still_there' }],
                  findings: [finding('blocker', earlier.file, earlier.line, other)]
                }
              },
              { taskOutOfScope, earlier: [earlier] }
            )

            expect(value(unmarked.result).findings).toMatchObject([{ id: earlier.id, detail: earlier.detail }])

            const bySeat = yield* reviewing({
              code: {
                summary: 'Unsafe.',
                findings: [finding('blocker', 'src/saml.ts', 3, 'Accepts unsigned assertions')]
              },
              quality: {
                summary: 'Unsafe.',
                findings: [
                  finding('blocker', 'src/saml.ts', 3, other),
                  finding('blocker', 'src/saml.ts', 3, 'Accepts unsigned assertions')
                ]
              }
            })

            expect(value(bySeat.result).findings).toMatchObject([
              { id: 'src/saml.ts:3', detail: 'Accepts unsigned assertions', seats: ['code-review', 'quality'] },
              { id: 'src/saml.ts:3 (2)', detail: other, seats: ['quality'] }
            ])

            const reworded = yield* reviewing({
              code: {
                summary: 'Unsafe.',
                findings: [finding('blocker', 'src/saml.ts', 3, 'Accepts unsigned assertions')]
              },
              quality: { summary: 'Unsafe.', findings: [finding('blocker', 'src/saml.ts', 3, other)] }
            })

            expect(value(reworded.result).findings).toMatchObject([
              { id: 'src/saml.ts:3', severity: 'blocker', seats: ['code-review', 'quality'] }
            ])
            expect(value(reworded.result).findings).toHaveLength(1)

            const sameCase = yield* reviewing({
              code: {
                summary: 'Unsafe.',
                findings: [outOfScope('blocker', 'src/saml.ts', 3, 'Accepts unsigned assertions')]
              },
              quality: { summary: 'Unsafe.', findings: [outOfScope('blocker', 'src/saml.ts', 3, other)] }
            })

            expect(value(sameCase.result).findings).toMatchObject([
              { id: 'src/saml.ts:3', severity: 'blocker', seats: ['code-review', 'quality'] }
            ])
            expect(value(sameCase.result).findings).toHaveLength(1)

            const markedFirst = yield* reviewing({
              code: {
                summary: 'Unsafe.',
                findings: [outOfScope('blocker', 'src/saml.ts', 3, 'Accepts unsigned assertions')]
              },
              quality: { summary: 'Unsafe.', findings: [finding('blocker', 'src/saml.ts', 3, other)] }
            })

            expect(value(markedFirst.result).findings).toHaveLength(1)

            const otherCase = yield* reviewing({
              code: {
                summary: 'Unsafe.',
                findings: [outOfScope('blocker', 'src/saml.ts', 3, 'Accepts unsigned assertions', 1)]
              },
              quality: { summary: 'Unsafe.', findings: [outOfScope('blocker', 'src/saml.ts', 3, other)] }
            })

            expect(value(otherCase.result).findings).toMatchObject([
              { id: 'src/saml.ts:3', seats: ['code-review'] },
              { id: 'src/saml.ts:3 (2)', detail: other, seats: ['quality'] }
            ])

            const unmarkedFirst = yield* reviewing({
              code: {
                summary: 'Unsafe.',
                findings: [finding('blocker', 'src/saml.ts', 3, 'Accepts unsigned assertions')]
              },
              quality: { summary: 'Unsafe.', findings: [outOfScope('blocker', 'src/saml.ts', 3, other)] }
            })

            expect(value(unmarkedFirst.result).findings).toMatchObject([
              { id: 'src/saml.ts:3', seats: ['code-review'] },
              { id: 'src/saml.ts:3 (2)', detail: other, seats: ['quality'] }
            ])

            const withoutList = yield* reviewing(
              {
                code: {
                  summary: 'Unsafe.',
                  findings: [finding('blocker', 'src/saml.ts', 3, 'Accepts unsigned assertions')]
                },
                quality: { summary: 'Unsafe.', findings: [finding('blocker', 'src/saml.ts', 3, other)] }
              },
              {}
            )

            expect(value(withoutList.result).findings).toMatchObject([
              { id: 'src/saml.ts:3', seats: ['code-review', 'quality'] }
            ])
          })
        ))
    })

    it('numbers no blank case, so none waives a finding', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* reviewing(
            {
              code: {
                summary: 'Broken.',
                findings: [outOfScope('major', 'src/saml.ts', 3, 'Ignores the audience', 2)]
              }
            },
            {
              taskOutOfScope: ['  ', 'SAML'],
              outOfScopeFindings: [
                {
                  ...earlier,
                  id: 'src/a.ts:1',
                  file: 'src/a.ts',
                  line: 1,
                  severity: 'major',
                  item: '  '
                }
              ]
            }
          )

          expect(prompts(run).code).toContain('1. SAML\n')
          expect(prompts(run).code).not.toContain('2. SAML')
          expect(value(run.result)).toMatchObject({
            blocking: true,
            findings: [{ id: 'src/a.ts:1' }, { id: 'src/saml.ts:3', severity: 'major' }]
          })
          expect(value(run.result)).not.toHaveProperty('outOfScopeFindings')
        })
      ))

    describe('judging a numbered criterion', () => {
      it('lets its number win over a line in `unmet` that names it, and opens it when they disagree', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const judging = (scope: Schema.Json, input: { readonly [field: string]: Schema.Json } = {}) =>
              reviewing({ code: { ...quiet, scope } }, { taskOutOfScope, unmetCriteria: ['Works offline'], ...input })

            const fix = {
              reviewed: 'abc',
              scope: { met: false, unmet: ['Works offline'] }
            }

            const reported = yield* judging(
              {
                met: false,
                unmet: ['Works offline'],
                criteria: [{ criterion: 1, reported: true }]
              },
              fix
            )

            expect(prompts(reported).code).not.toContain('- Works offline')
            expect(value(reported.result).scope).toEqual({
              met: true,
              unmet: [],
              reported: ['Works offline'],
              criteria: [{ criterion: 'Works offline', status: 'reported' }]
            })

            const apart = yield* judging({
              met: false,
              unmet: ['Works offline'],
              criteria: [{ criterion: 1, outOfScope: saml }]
            })

            expect(value(apart.result).scope).toMatchObject({
              met: true,
              unmet: [],
              outOfScope: [{ part: 'Works offline', item: 'SAML' }]
            })

            for (const criteria of [[{ criterion: 1, met: true }], [{ criterion: 1 }]]) {
              const disagreeing = yield* judging({
                met: false,
                unmet: [{ part: 'Works offline', outOfScope: saml }],
                criteria
              })

              expect(value(disagreeing.result).scope).toEqual({
                met: false,
                unmet: ['Works offline'],
                criteria: [{ criterion: 'Works offline', status: 'open' }]
              })
            }
          })
        ))

      it('numbers the criteria the implementer answered met too, so one Review finds out of scope is named', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* reviewing(
              {
                code: {
                  ...quiet,
                  scope: {
                    met: true,
                    unmet: [],
                    criteria: [{ criterion: 2, outOfScope: saml }]
                  }
                }
              },
              {
                taskOutOfScope,
                unmetCriteria: ['Prints totals'],
                metCriteria: ['Exports CSV offline']
              }
            )

            expect(prompts(run).code).toContain('1. Prints totals\n2. Exports CSV offline')
            expect(prompts(run).code).toContain('The implementer answered 1 not met')
            expect(value(run.result).scope).toEqual({
              met: false,
              unmet: ['Prints totals'],
              outOfScope: [{ part: 'Exports CSV offline', item: 'SAML' }],
              criteria: [
                {
                  criterion: 'Exports CSV offline',
                  status: 'out_of_scope',
                  item: 'SAML'
                }
              ]
            })

            const allMet = yield* reviewing(
              { code: { ...quiet, scope: { met: true, unmet: [] } } },
              { taskOutOfScope, metCriteria: ['Exports CSV offline'] }
            )

            expect(prompts(allMet).code).toContain('The implementer answered each of them met')
            expect(value(allMet.result).scope).toEqual({
              met: true,
              unmet: []
            })
          })
        ))

      it('has every seat judge the criteria as the Task has them now once a person edited them, naming none', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const edited = "A person edited the Task's acceptance criteria during the Run."

            const run = yield* reviewing(
              { code: { ...quiet, scope: { met: true, unmet: [] } }, quality: quiet },
              { taskOutOfScope, metCriteria: ['Prints totals'], criteriaEdited: true }
            )

            expect(prompts(run).code).toContain(edited)
            expect(prompts(run).quality).toContain(edited)

            const unedited = yield* reviewing(
              { code: { ...quiet, scope: { met: true, unmet: [] } }, quality: quiet },
              { taskOutOfScope, metCriteria: ['Prints totals'] }
            )

            expect(prompts(unedited).code).not.toContain(edited)
          })
        ))

      it('reads a line in `unmet` tied to a criterion by its number as that criterion, whose number wins', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const fix = {
              taskOutOfScope,
              unmetCriteria: ['Works offline'],
              reviewed: 'abc',
              scope: { met: false, unmet: ['The app works without a network'] }
            }

            const judging = (scope: Schema.Json) => reviewing({ code: { ...quiet, scope } }, fix)

            const byAnswer = yield* judging({
              met: false,
              unmet: [{ part: 'The app works without a network', criterion: 1 }],
              criteria: [{ criterion: 1, reported: true }]
            })

            expect(prompts(byAnswer).code).toContain(
              'unless it is one of the numbered criteria below: judge that one by its number alone'
            )
            expect(value(byAnswer.result).scope).toEqual({
              met: true,
              unmet: [],
              reported: ['Works offline'],
              criteria: [{ criterion: 'Works offline', status: 'reported' }]
            })

            const byList = yield* judging({
              met: false,
              unmet: [{ part: 'The app works without a network', criterion: 1, outOfScope: saml }],
              criteria: [{ criterion: 1, outOfScope: saml }]
            })

            expect(value(byList.result).scope).toMatchObject({
              met: true,
              unmet: [],
              outOfScope: [{ part: 'Works offline', item: 'SAML' }]
            })

            const excluded = yield* reviewing(
              {
                code: {
                  ...quiet,
                  scope: {
                    met: true,
                    unmet: [{ part: 'Offline export is unavailable', criterion: 1, outOfScope: saml }]
                  }
                }
              },
              { taskOutOfScope, metCriteria: ['Exports CSV offline'] }
            )

            expect(value(excluded.result).scope).toEqual({
              met: true,
              unmet: [],
              outOfScope: [{ part: 'Exports CSV offline', item: 'SAML' }],
              criteria: [{ criterion: 'Exports CSV offline', status: 'out_of_scope', item: 'SAML' }]
            })
          })
        ))

      it('judges again a criterion an earlier round found not done, though the implementer answered it met', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const fix = {
              taskOutOfScope,
              metCriteria: ['Prints totals', 'Exports CSV offline'],
              reviewed: 'abc',
              scope: {
                met: false,
                unmet: ['The Promise', 'Exports CSV offline'],
                criteria: [{ criterion: 'Exports CSV offline', status: 'open' }]
              }
            }

            const omitted = yield* reviewing({ code: { ...quiet, scope: { met: true, unmet: [] } } }, fix)

            expect(prompts(omitted).code).toContain('An earlier round found 2 not done. Judge 2 every time')
            expect(prompts(omitted).code).toContain('- The Promise')
            expect(value(omitted.result).scope).toMatchObject({ met: false, unmet: ['Exports CSV offline'] })

            const judged = yield* reviewing(
              { code: { ...quiet, scope: { met: true, unmet: [], criteria: [{ criterion: 2, met: true }] } } },
              fix
            )

            expect(value(judged.result).scope).toMatchObject({ met: true, unmet: [] })
          })
        ))

      it('tells the scope seat which criteria the implementer answered after merge, never as met', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* reviewing(
              { code: { ...quiet, scope: { met: true, unmet: [] } } },
              { taskOutOfScope, metCriteria: ['Prints totals'], afterMergeCriteria: ['Scales'] }
            )

            expect(prompts(run).code).toContain('1. Prints totals\n2. Scales')
            expect(prompts(run).code).toContain('The implementer answered 2 after merge')
            expect(prompts(run).code).not.toContain('answered each of them met')
          })
        ))
    })

    describe('given the findings earlier reviews kept apart', () => {
      const apart = { ...earlier, severity: 'major' as const, item: 'SAML' }

      const given = (
        listed: readonly string[],
        code: Schema.Json = quiet,
        rest: { readonly [field: string]: Schema.Json } = { reviewed: 'abc' }
      ) =>
        reviewing(
          { code },
          {
            ...(listed.length === 0 ? undefined : { taskOutOfScope: [...listed] }),
            outOfScopeFindings: [apart],
            ...rest
          }
        )

      it('keeps reporting them while the Task lists their case', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* given(taskOutOfScope)

            expect(prompts(run).code).not.toContain(apart.detail)
            expect(value(run.result)).toMatchObject({ blocking: false, findings: [], followUps: [] })
            expect<unknown>(value(run.result).outOfScopeFindings).toEqual([apart])

            const again = yield* given(taskOutOfScope, {
              summary: 'Fine.',
              findings: [
                outOfScope('minor', apart.file, apart.line, apart.detail),
                outOfScope('major', apart.file, apart.line, 'Resets it', 1)
              ]
            })

            expect(value(again.result).outOfScopeFindings).toMatchObject([
              { severity: 'major', detail: apart.detail, item: 'SAML' },
              { severity: 'major', detail: 'Resets it', item: 'Password reset' }
            ])
          })
        ))

      it('reports a carried minor said again as a major at that severity, and a problem only its words contain', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const minor = {
              ...apart,
              severity: 'minor' as const,
              detail: '[Validate assertions] The key ignores the locale'
            }

            const run = yield* reviewing(
              {
                code: {
                  summary: 'Fine.',
                  findings: [
                    {
                      ...outOfScope('major', apart.file, apart.line, 'The key ignores the locale'),
                      rule: 'Validate assertions'
                    },
                    outOfScope('minor', apart.file, apart.line, 'locale')
                  ]
                }
              },
              { taskOutOfScope, outOfScopeFindings: [minor], reviewed: 'abc' }
            )

            expect(value(run.result).outOfScopeFindings).toMatchObject([
              { id: apart.id, severity: 'major', detail: minor.detail, item: 'SAML' },
              { id: `${apart.id} (2)`, severity: 'minor', detail: 'locale', item: 'SAML' }
            ])
          })
        ))

      it('has one judged again, and blocks on it, once the Task no longer lists its case', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            for (const listed of [['Password reset'], []]) {
              const run = yield* given(listed)

              expect(prompts(run).code).toContain(`- ${apart.id} (major): ${apart.detail}`)
              expect(value(run.result)).toMatchObject({
                blocking: true,
                findings: [{ id: apart.id, detail: apart.detail }],
                followUps: [{ id: apart.id, status: 'still_there' }]
              })
              expect(value(run.result)).not.toHaveProperty('outOfScopeFindings')

              const done = yield* given(listed, { ...quiet, followUps: [{ id: apart.id, status: 'fixed' }] })

              expect(value(done.result)).toMatchObject({ blocking: false, findings: [] })
            }

            const moved = yield* given(['Password reset'], {
              ...quiet,
              followUps: [{ id: apart.id, status: 'still_there', outOfScope: 1 }]
            })

            expect(value(moved.result)).toMatchObject({
              blocking: false,
              outOfScopeFindings: [{ id: apart.id, item: 'Password reset' }]
            })
          })
        ))

      it('judges it again apart from an open finding on its line, which a rebuttal settles alone', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const open: MergedFinding = { ...earlier, severity: 'major', detail: 'Name the key' }
            const reopened = `${apart.id} (Out of scope: SAML)`
            const run = yield* given(['Password reset'], quiet, { earlier: [open] })

            expect(prompts(run).code).toContain(`- ${reopened} (major): ${apart.detail}`)
            expect(value(run.result)).toMatchObject({
              blocking: true,
              findings: [
                { id: open.id, detail: open.detail },
                { id: reopened, detail: apart.detail }
              ]
            })

            const rebutted = yield* given(
              ['Password reset'],
              { ...quiet, verdicts: [{ findingId: open.id, accepted: true, reason: 'It is named.' }] },
              { earlier: [open], rebuttals: [{ findingId: open.id, reason: 'It is named.' }] }
            )

            expect(value(rebutted.result)).toMatchObject({
              blocking: true,
              findings: [{ id: reopened, severity: 'major', detail: apart.detail }]
            })
          })
        ))

      it('gives each finding reopened on one line an id no other has, so none overwrites another', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const open: MergedFinding = { ...earlier, severity: 'major', detail: 'Name the key' }
            const reopened = `${apart.id} (Out of scope: SAML)`
            const second = { ...apart, severity: 'minor' as const, detail: 'Logs the key' }
            const named = { ...apart, id: reopened, detail: 'Drops the audience' }

            for (const carried of [
              [apart, second],
              [named, apart]
            ]) {
              const run = yield* given(['Password reset'], quiet, { earlier: [open], outOfScopeFindings: carried })
              const { findings } = value(run.result)

              expect(new Set(findings.map(finding => finding.id)).size).toBe(3)
              expect(findings.map(finding => finding.detail).sort()).toEqual(
                [open.detail, ...carried.map(finding => finding.detail)].sort()
              )
            }
          })
        ))

      it('still reviews the whole change when it fixes nothing, and keeps one a seat puts in scope open', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const run = yield* runReview(review, {
              input: { ...range, taskOutOfScope: ['Password reset'], outOfScopeFindings: [apart] },
              outputs: panel({
                code: { ...quiet, followUps: [{ id: apart.id, status: 'still_there', outOfScope: 1 }] },
                quality: { ...quiet, followUps: [{ id: apart.id, status: 'fixed' }] }
              })
            })

            expect(run.agentLaunches.map(launch => launch.step).sort()).toEqual([
              'seated[code-review]/review',
              'seated[quality]/review'
            ])
            expect(prompts(run).quality).toContain(apart.detail)
            expect(value(run.result)).toMatchObject({ blocking: false, outOfScopeFindings: [{ id: apart.id }] })

            const disputed = yield* runReview(review, {
              input: { ...range, taskOutOfScope: ['Password reset'], outOfScopeFindings: [apart] },
              outputs: panel({
                code: { ...quiet, followUps: [{ id: apart.id, status: 'still_there', outOfScope: 1 }] },
                quality: { ...quiet, followUps: [{ id: apart.id, status: 'changed' }] }
              })
            })

            expect(value(disputed.result)).toMatchObject({ blocking: true, findings: [{ id: apart.id }] })
          })
        ))
    })

    it('numbers the criteria the implementer answered not met, and returns how it judged each in their exact words', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const unmetCriteria = ['Works offline', 'Prints totals']
          const apart = { criterion: 'Works offline', status: 'out_of_scope' as const, item: 'SAML' }

          const judging = (scope: Schema.Json, listed: readonly string[] = taskOutOfScope) =>
            reviewing(
              { code: { ...quiet, scope } },
              { unmetCriteria, ...(listed.length === 0 ? undefined : { taskOutOfScope: [...listed] }) }
            )

          const run = yield* judging({
            met: false,
            unmet: ['Totals never reach the printer'],
            criteria: [{ criterion: 1, outOfScope: saml }]
          })

          expect(prompts(run).code).toContain('1. Works offline\n2. Prints totals')
          expect(prompts(run).code).toContain('in `criteria` alone, by its number, as `{ criterion, met }`')
          expect(prompts(run).quality).not.toContain('Works offline')
          // A numbered criterion the seat leaves unjudged is unmet, so no review passes on a part of them.
          // Without the Task's criteria, a line no number names is a gap.
          expect(value(run.result).scope).toEqual({
            met: false,
            unmet: ['Prints totals'],
            outOfScope: [{ part: 'Works offline', item: 'SAML' }],
            criteria: [apart],
            gaps: ['Totals never reach the printer']
          })

          for (const criteria of [[], [{ criterion: 1, outOfScope: saml }], [{ criterion: 3, met: true }]]) {
            const partly = yield* judging({ met: true, unmet: [], criteria })

            expect(value(partly.result).scope).toMatchObject({
              met: false,
              unmet: expect.arrayContaining(['Prints totals'])
            })
          }

          // One an answer put out of scope is reported, never unmet.
          const answered = yield* judging({
            met: true,
            unmet: [],
            criteria: [
              { criterion: 1, reported: true },
              { criterion: 2, met: true }
            ]
          })

          expect(prompts(answered).code).toContain('set `reported` to true instead')
          expect(value(answered.result).scope).toEqual({
            met: true,
            unmet: [],
            reported: ['Works offline'],
            criteria: [
              { criterion: 'Works offline', status: 'reported' },
              { criterion: 'Prints totals', status: 'met' }
            ]
          })

          // One the seat names in `reported`, as an answer put it out of scope, is reported though its number has no flag.
          const named = yield* judging({
            met: true,
            unmet: [],
            reported: ['Works offline'],
            criteria: [
              { criterion: 1, met: false },
              { criterion: 2, met: true }
            ]
          })

          expect(value(named.result).scope).toEqual({
            met: true,
            unmet: [],
            reported: ['Works offline'],
            criteria: [
              { criterion: 'Works offline', status: 'reported' },
              { criterion: 'Prints totals', status: 'met' }
            ]
          })

          const alone = yield* judging({
            met: false,
            unmet: [],
            criteria: [
              { criterion: 1, outOfScope: saml },
              { criterion: 2, met: true }
            ]
          })

          expect(value(alone.result).scope).toEqual({
            met: true,
            unmet: [],
            outOfScope: [{ part: 'Works offline', item: 'SAML' }],
            criteria: [apart, { criterion: 'Prints totals', status: 'met' }]
          })

          // One not done, in no listed case or judged two ways, is unmet in the implementer's words.
          const totals = { criterion: 2, met: true }
          const printed = { criterion: 'Prints totals', status: 'met' as const }

          for (const criteria of [
            [{ criterion: 1, outOfScope: 3 }, totals],
            [{ criterion: 1 }, totals],
            [{ criterion: 1, met: true }, { criterion: 1, outOfScope: saml }, totals]
          ]) {
            const open = yield* judging({ met: true, unmet: [], criteria })

            expect(value(open.result).scope).toEqual({
              met: false,
              unmet: ['Works offline'],
              criteria: [{ criterion: 'Works offline', status: 'open' }, printed]
            })
          }

          const unnumbered = yield* judging({
            met: false,
            unmet: [],
            criteria: [{ criterion: 3, outOfScope: saml }, { criterion: 1, met: true }, totals]
          })

          expect(value(unnumbered.result).scope).toEqual({
            met: false,
            unmet: [],
            criteria: [{ criterion: 'Works offline', status: 'met' }, printed]
          })

          const half = yield* judging({
            met: false,
            unmet: [{ part: 'Offline SAML', outOfScope: saml }, 'Offline passwords'],
            criteria: [{ criterion: 1, met: true }, totals]
          })

          // A line no number names is a gap without the Task's criteria.
          expect(value(half.result).scope).toEqual({
            met: true,
            unmet: [],
            gaps: ['Offline passwords'],
            outOfScope: [{ part: 'Offline SAML', item: 'SAML' }],
            criteria: [{ criterion: 'Works offline', status: 'met' }, printed]
          })

          const unlisted = yield* judging({ met: false, unmet: ['Works offline'] }, [])

          expect(prompts(unlisted).code).not.toContain('acceptance criteria are numbered below')
        })
      ))

    it('carries only the exclusion of a criterion to a review of a fix that gives none, so only a fresh judgement meets it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const scope = {
            met: true,
            unmet: [],
            outOfScope: [{ part: 'Works offline', item: 'SAML' }],
            criteria: [
              { criterion: 'Works offline', status: 'out_of_scope', item: 'SAML' },
              { criterion: 'Prints totals', status: 'met' }
            ]
          }

          const fixReview = (judged: Schema.Json | undefined) =>
            reviewing(
              { code: { ...quiet, ...(judged === undefined ? undefined : { scope: judged }) } },
              { taskOutOfScope, unmetCriteria: ['Works offline', 'Prints totals'], reviewed: 'abc', scope }
            )

          const unjudged = yield* fixReview(undefined)

          expect(value(unjudged.result).scope).toEqual({
            met: false,
            unmet: ['Prints totals'],
            outOfScope: [{ part: 'Works offline', item: 'SAML' }]
          })

          const fresh = yield* fixReview({ met: true, unmet: [], criteria: [{ criterion: 2, met: true }] })

          expect(value(fresh.result).scope).toEqual({
            met: true,
            unmet: [],
            outOfScope: [{ part: 'Works offline', item: 'SAML' }],
            criteria: [{ criterion: 'Prints totals', status: 'met' }]
          })

          // One an earlier answer reported and the fix review now judges met is met, no longer reported.
          const answered = yield* reviewing(
            { code: { ...quiet, scope: { met: true, unmet: [], criteria: [{ criterion: 1, met: true }] } } },
            {
              taskOutOfScope,
              unmetCriteria: ['Works offline'],
              reviewed: 'abc',
              scope: {
                met: true,
                unmet: [],
                reported: ['Works offline', 'Sends invoices'],
                criteria: [{ criterion: 'Works offline', status: 'reported' }]
              }
            }
          )

          expect(value(answered.result).scope).toEqual({
            met: true,
            unmet: [],
            reported: ['Sends invoices'],
            criteria: [{ criterion: 'Works offline', status: 'met' }]
          })

          // A seat that calls the scope unmet is not overruled by a report of a criterion it judged met by number.
          for (const earlier of [undefined, { met: true, unmet: [], reported: ['Works offline'] }]) {
            const conflicting = yield* reviewing(
              {
                code: {
                  ...quiet,
                  scope: { met: false, unmet: [], reported: ['Works offline'], criteria: [{ criterion: 1, met: true }] }
                }
              },
              {
                taskOutOfScope,
                unmetCriteria: ['Works offline'],
                ...(earlier === undefined ? undefined : { reviewed: 'abc', scope: earlier })
              }
            )

            expect(value(conflicting.result).scope).toEqual({
              met: false,
              unmet: [],
              criteria: [{ criterion: 'Works offline', status: 'met' }]
            })
          }
        })
      ))

    it('never takes scope as met while a part is left unmet', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const loggingOut = ['Users can log out']

          for (const unmet of [
            ['Users can log out'],
            [{ part: 'Users can log out', outOfScope: 3 }],
            ['Users can log out', { part: 'Users can sign in', outOfScope: saml }]
          ]) {
            const run = yield* reviewing(
              { code: { ...quiet, scope: { met: true, unmet } } },
              { taskOutOfScope, taskCriteria: loggingOut }
            )

            expect(value(run.result).scope).toMatchObject({ met: false, unmet: ['Users can log out'] })
            expect(value(run.result).summary).toContain('Not ready')
          }

          const unlisted = yield* reviewing(
            { code: { ...quiet, scope: { met: true, unmet: ['Users can log out'] } } },
            { taskCriteria: loggingOut }
          )

          expect(value(unlisted.result).scope).toEqual({
            met: true,
            unmet: ['Users can log out'],
            ...judgedOn(loggingOut)
          })

          const removed = yield* reviewing(
            { code: { ...quiet, scope: { met: true, unmet: [{ part: 'Users can log out', outOfScope: 1 }] } } },
            { taskCriteria: loggingOut }
          )

          expect(value(removed.result).scope).toEqual({
            met: false,
            unmet: ['Users can log out'],
            ...judgedOn(loggingOut)
          })
        })
      ))

    it('never reports an out-of-scope case as unmet scope, however the part is worded', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const stored: string[] = []
          const part = 'Users can sign in through their identity provider'
          const taskCriteria = [part, 'Users can log out']

          const judging = (scope: Schema.Json) =>
            runReview(review, {
              input: { ...range, taskOutOfScope, taskCriteria },
              outputs: panel({ code: { ...quiet, scope } }),
              activities: {
                artifact: {
                  run: request =>
                    Effect.sync(() => void stored.push(request.text)).pipe(Effect.as({ artifactId: 'a1' }))
                }
              }
            })

          const only = yield* judging({ met: false, unmet: [{ part, outOfScope: saml }] })

          expect(value(only.result).scope).toEqual({
            met: true,
            unmet: [],
            outOfScope: [{ part, item: 'SAML' }],
            ...judgedOn(taskCriteria)
          })
          expect(value(only.result).summary).not.toContain('Not ready')
          expect(stored[0]).toContain(
            `In a case the Task lists as Out of scope, so reported, not blocking:\n- ${part} (Out of scope: SAML)`
          )

          const twice = yield* judging({ met: false, unmet: [part, { part, outOfScope: saml }] })

          expect(value(twice.result).scope).toEqual({
            met: true,
            unmet: [],
            outOfScope: [{ part, item: 'SAML' }],
            ...judgedOn(taskCriteria)
          })

          const other = yield* judging({ met: false, unmet: [{ part, outOfScope: saml }, 'Users can log out'] })

          expect(value(other.result).scope).toEqual({
            met: false,
            unmet: ['Users can log out'],
            outOfScope: [{ part, item: 'SAML' }],
            ...judgedOn(taskCriteria)
          })
        })
      ))

    describe('whose earlier review put a part out of scope', () => {
      const part = 'Users can sign in through their identity provider'
      const waived = { part, item: 'SAML' }
      const scope = { met: false, unmet: ['Users can log out'], outOfScope: [waived] }
      const taskCriteria = ['Users can log out', part]
      const judged = judgedOn(taskCriteria)

      const rejudged = (judged: Schema.Json | undefined, listed: readonly string[] = taskOutOfScope) =>
        reviewing(
          { code: { ...quiet, ...(judged === undefined ? undefined : { scope: judged }) } },
          { taskOutOfScope: [...listed], reviewed: 'abc', scope, taskCriteria }
        )

      it('keeps it there unless the review of the fix finds it unmet', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            for (const met of [true, false]) {
              const run = yield* rejudged({ met, unmet: [] })

              expect(value(run.result).scope).toEqual({ met, unmet: [], outOfScope: [waived], ...judged })
              expect(prompts(run).code).toContain(
                `They stay reported apart, so leave them out of \`unmet\`:\n- ${part} (Out of scope: SAML)`
              )
            }

            const again = yield* rejudged({ met: false, unmet: [{ part, outOfScope: saml }] })
            expect(value(again.result).scope).toEqual({ met: true, unmet: [], outOfScope: [waived], ...judged })

            const undone = yield* rejudged({ met: false, unmet: [part] })
            expect(value(undone.result).scope).toEqual({ met: false, unmet: [part], ...judged })

            const unjudged = yield* rejudged(undefined)
            expect(value(unjudged.result).scope).toEqual(scope)
          })
        ))

      it('has it judged again as unmet when the Task no longer lists its case', () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const unmet = ['Users can log out', part]
            const unjudged = yield* rejudged(undefined, ['Password reset'])

            expect(prompts(unjudged).code).toContain(unmet.map(item => `- ${item}`).join('\n'))
            expect(value(unjudged.result).scope).toEqual({ met: false, unmet })

            const done = yield* rejudged({ met: true, unmet: [] }, [])
            expect(value(done.result).scope).toEqual({ met: true, unmet: [], ...judged })
          })
        ))
    })

    it('takes scope a seat judged not met as not met when nothing is out of scope', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* reviewing({ code: { ...quiet, scope: { met: false, unmet: [] } } })

          expect(value(run.result).scope).toEqual({ met: false, unmet: [] })
        })
      ))

    it('gives both seats its numbered list, and has the scope seat judge the change against the Promise', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { code, quality } = prompts(yield* reviewing())

          for (const prompt of [code, quality]) {
            expect(prompt).toContain('and no other list in your brief is')
            expect(prompt).toContain('1. Password reset\n2. SAML')
            expect(prompt).toContain('A blocker there, such as a security hole or lost data, still blocks')
          }

          expect(code).toContain("make the Task's Promise true, if it has one")
          expect(code).toContain("one of the Task's numbered out-of-scope cases is never unmet")
          expect(quality).not.toContain("make the Task's Promise true")
        })
      ))

    it('has the seat put an earlier finding out of scope in a review of a fix', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* reviewing({}, { taskOutOfScope, earlier: [earlier] })

          expect(prompts(run).code).toContain('set `outOfScope` on its entry')
        })
      ))

    it('is reviewed as before without the list, whatever the seats mark', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const seats = (mark: { readonly outOfScope?: number }) => ({
            code: {
              summary: 'Broken.',
              findings: [
                { ...finding('major', 'src/login.ts', 3, 'Skips the password'), ...mark },
                { ...finding('minor', 'src/login.ts', 9, 'Name the constant'), ...mark }
              ],
              followUps: [{ id: 'src/old.ts:1', status: 'still_there', ...mark }],
              scope: { met: false, unmet: [{ part: 'Users can log out', ...mark }] }
            }
          })

          const old: MergedFinding = { ...earlier, id: 'src/old.ts:1', file: 'src/old.ts', line: 1, severity: 'major' }

          const taskCriteria = ['Users can log out']
          const unmarked = yield* reviewing(seats({}), { earlier: [old], taskCriteria })

          expect(value(unmarked.result)).toEqual({
            summary: 'Blocking: fix src/old.ts:1, src/login.ts:3 before merging.',
            findings: [
              old,
              {
                id: 'src/login.ts:3',
                ...finding('major', 'src/login.ts', 3, 'Skips the password'),
                seats: ['code-review']
              },
              {
                id: 'src/login.ts:9',
                ...finding('minor', 'src/login.ts', 9, 'Name the constant'),
                seats: ['code-review']
              }
            ],
            followUps: [{ id: 'src/old.ts:1', status: 'still_there' }],
            verdicts: [],
            blocking: true,
            artifactId: 'Review findings',
            scope: { met: false, unmet: ['Users can log out'], ...judgedOn(taskCriteria) }
          })

          for (const input of [
            { earlier: [old], taskCriteria },
            { earlier: [old], taskOutOfScope: [], taskCriteria }
          ]) {
            const marked = yield* reviewing(seats({ outOfScope: 1 }), input)

            expect(value(marked.result)).toEqual(value(unmarked.result))

            for (const launch of marked.agentLaunches) expect(launch.prompt).not.toMatch(/out-of-scope|Out of scope/)
          }
        })
      ))
  })

  it('returns no scope when the code-review seat had no Task to judge, so it never reads as met', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, { input: range, outputs: panel() })

        expect(value(run.result)).not.toHaveProperty('scope')
      })
    ))
})

describe('built of Steps', () => {
  it('visits the range, the checks, each seat by its name, the findings and, on a ChangeRequest, what to do', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const ended = (run: { readonly visits: readonly { readonly name: string; readonly outcome: string }[] }) =>
          run.visits.map(visit => [visit.name, visit.outcome])

        const onRange = yield* runReview(review, { input: range, outputs: panel() })

        const reviewed = [
          ['ranged', 'Ranged'],
          ['checked', 'Checked'],
          ['seated[code-review]', 'succeeded'],
          ['seated[quality]', 'succeeded'],
          ['judged', 'Reviewed']
        ]

        expect(ended(onRange)).toEqual(reviewed)

        const onChangeRequest = yield* runReview(review, { input: { changeRequestId: 'cr-123' }, outputs: panel() })

        expect(ended(onChangeRequest)).toEqual([...reviewed, ['followedUp', 'Done']])

        const missing = yield* runReview(review, { input: {} })

        expect(ended(missing)).toEqual([['ranged', 'ReviewTargetMissing']])
      })
    ))

  it('says Done, not Fixed or Built, when the Build it chose found nothing to change', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const unchanged = {
          status: 'nothing_to_do',
          summary: 'Already fixed on the branch',
          claims: [],
          criteria: [],
          revision: 'r0',
          tree: 'tree-r0'
        }

        for (const [next, child] of [
          ['Fix here', 'followedUp/fix'],
          ['Build from it', 'followedUp/build']
        ] as const) {
          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123', next },
            outputs: panel(),
            children: { [child]: unchanged }
          })

          expect(run.visits.at(-1)).toMatchObject({ name: 'followedUp', outcome: 'Done' })
          expect(value(run.result).next).toEqual({
            choice: next,
            detail: 'Nothing needed changing: Already fixed on the branch'
          })
        }
      })
    ))

  it('names the ChangeRequest the Build left open when it found nothing to change', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, {
          input: { changeRequestId: 'cr-123', next: 'Build from it' },
          outputs: panel(),
          children: {
            'followedUp/build': {
              status: 'nothing_to_do',
              summary: 'Already on the target',
              claims: [],
              criteria: [],
              revision: 'r0',
              tree: 'tree-r0',
              changeRequest: { id: 'cr-9', number: '9', url: 'https://code.example/pull/9' }
            }
          }
        })

        expect(value(run.result).next).toEqual({
          choice: 'Build from it',
          detail: 'Nothing needed changing, so close https://code.example/pull/9: Already on the target'
        })
      })
    ))

  it('says Done, not Fixed, when the Build it chose failed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, {
          input: { changeRequestId: 'cr-123', next: 'Fix here' },
          outputs: panel(),
          children: { 'followedUp/fix': scriptedFailure('The branch is busy') }
        })

        expect(run.visits.at(-1)).toMatchObject({ name: 'followedUp', outcome: 'Done' })
        expect(value(run.result).next).toEqual({ choice: 'Fix here', detail: expect.any(String) })
      })
    ))

  const found = { ...earlier, id: 'src/new.ts:3', file: 'src/new.ts', line: 3, seats: ['code-review'] }

  const unscoped = {
    summary: 'Blocking: fix src/new.ts:3 before merging.',
    findings: [found],
    followUps: [],
    verdicts: [],
    blocking: true,
    artifactId: 'Review findings'
  }

  const first = { ...unscoped, scope: { met: true, unmet: [] } }

  const later = {
    ...first,
    summary: 'Blocking: fix src/cache.ts:40, src/new.ts:3 before merging.',
    findings: [earlier, found],
    followUps: [{ id: earlier.id, status: 'still_there' }]
  }

  const calls: readonly { readonly caller: string; readonly input: Schema.Json; readonly output: unknown }[] = [
    {
      caller: 'Build',
      input: {
        rebuttals: [{ findingId: earlier.id, reason: 'The locale is fixed' }],
        earlier: [earlier],
        reviewed: 'r1',
        outcome: 'feature',
        failing: ['lint'],
        notRun: ['test skipped 1 new test'],
        claims: ['Keyed the cache by locale']
      },
      output: { ...later, failing: ['lint'] }
    },
    {
      caller: 'Conductor, of the files a catch-up left',
      input: { files: ['src/new.ts'], since: 'caught-up' },
      output: unscoped
    },
    {
      caller: 'Conductor, since an approved head',
      input: { approved: 'approved-head', notRun: ['test skipped 1 new test'] },
      output: unscoped
    },
    {
      caller: 'Hillclimb',
      input: { outcome: 'performance', claims: ['Cut the p95'], earlier: [earlier], reviewed: 'r1' },
      output: later
    },
    { caller: 'Tidy', input: { outcome: 'refactor', claims: ['Moved the parser'] }, output: first }
  ]

  for (const { caller, input, output } of calls)
    it(`gives ${caller} its Output and nothing its Steps keep`, () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* runReview(review, {
            input: { ...range, ...toJsonObject(input) },
            outputs: panel({
              code: {
                summary: 'One problem.',
                findings: [finding('blocker', found.file, found.line, found.detail)],
                scope: { met: true, unmet: [] }
              }
            })
          })

          const given: unknown = value(run.result)

          expect(given).toStrictEqual(output)
          // Its caller verified the head.
          expect(run.steps.filter(taken => taken.name === 'checked/verify')).toEqual([])
        })
      ))

  it('returns where the delivery it reviewed lands', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const deliversTo = { target: 'default_branch', layer: 'team' } as const
        const run = yield* runReview(review, { input: { ...range, deliversTo }, outputs: panel() })

        expect(value(run.result).deliversTo).toEqual(deliversTo)
      })
    ))

  it('journals every visit of a review of 50 detailed findings whole', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const detailed = (seat: string) => ({
          ...quiet,
          findings: Array.from({ length: 50 }, (_, line) => ({
            ...finding('major', `src/${seat}.ts`, line + 1, 'd'.repeat(1100)),
            rule: 'r'.repeat(200),
            checked: Array.from({ length: 4 }, (_, index) => `${index}${'c'.repeat(150)}`)
          }))
        })

        const run = yield* runReview(review, {
          input: { changeRequestId: 'cr-123', earlier: [earlier], next: 'Done' },
          outputs: panel({ code: detailed('code') })
        })

        expect(value(run.result).findings).toHaveLength(51)

        const visits = Object.entries(run.journal.activities).filter(([name]) => name.startsWith('step/'))

        // A fix the code-review seat alone reviews.
        expect(visits).toHaveLength(5)

        for (const [, entry] of visits) expect(JSON.stringify(entry)).not.toContain('Left out')
        // It is in the review followed up already.
        expect(run.visits.at(-1)?.payload).not.toHaveProperty(['input', 'earlier'])
      })
    ))
})

describe("the Kit's exports of Review", () => {
  it('exports its Steps, their results and failures, and its seats', () => {
    expect(kit.steps).toMatchObject({ ranged, checked, seated, judged, followedUp })
    expect({
      ranged: kit.ranged,
      checked: kit.checked,
      seated: kit.seated,
      judged: kit.judged,
      followedUp: kit.followedUp
    }).toEqual({ ranged, checked, seated, judged, followedUp })
    expect({
      Ranged: kit.Ranged,
      Checked: kit.Checked,
      SeatOutput: kit.SeatOutput,
      ReviewReviewed: kit.ReviewReviewed,
      Posted: kit.Posted,
      ReviewFixed: kit.ReviewFixed,
      ReviewBuilt: kit.ReviewBuilt,
      ReviewDone: kit.ReviewDone,
      ReviewTargetMissing: kit.ReviewTargetMissing,
      ReviewBaseUnpinned: kit.ReviewBaseUnpinned,
      ReviewDiffEmpty: kit.ReviewDiffEmpty,
      ReviewSeat: kit.ReviewSeat,
      ReviewSeats: kit.ReviewSeats,
      reviewSeats: kit.reviewSeats
    }).toEqual({
      Ranged,
      Checked,
      SeatOutput,
      ReviewReviewed: Reviewed,
      Posted,
      ReviewFixed: Fixed,
      ReviewBuilt: Built,
      ReviewDone: Done,
      ReviewTargetMissing,
      ReviewBaseUnpinned,
      ReviewDiffEmpty,
      ReviewSeat,
      ReviewSeats,
      reviewSeats
    })
  })
})

describe('a fork of Review', () => {
  const security = {
    name: 'security',
    skill: 'security-and-hardening',
    focus: 'Review who may read and change what.'
  }

  const quietSecurity = { ...panel(), 'seated[security]/review': quiet }

  const forked = defineLoop({
    ...loops.review,
    agents: { ...loops.review.agents, security: 'security-reviewer' },
    provide: Layer.succeed(ReviewSeats, [...reviewSeats, security])
  })

  it('adds a third seat by listing it and naming its Agent, and its findings block', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(forked, {
          input: range,
          outputs: {
            ...panel({ code: { ...quiet, findings: [finding('minor', 'src/api.ts', 12, 'Rename this')] } }),
            'seated[security]/review': {
              summary: 'Anyone reads it.',
              findings: [finding('blocker', 'src/api.ts', 12, 'No authorization')]
            }
          }
        })

        expect(value(run.result)).toMatchObject({
          summary: 'Blocking: fix src/api.ts:12 before merging.',
          blocking: true,
          findings: [{ id: 'src/api.ts:12', detail: 'No authorization', seats: ['code-review', 'security'] }]
        })

        const seat = run.agentLaunches.find(launch => launch.step === 'seated[security]/review')

        expect(run.agentLaunches).toHaveLength(3)
        expect(seat?.agent).toBe('security-reviewer')
        expect(seat?.prompt).toContain('Follow your `security-and-hardening` skill')
        expect(seat?.prompt).toContain(security.focus)
        expect(seat?.prompt).not.toContain('Acceptance Criteria')
        expect(run.agentLaunches.every(launch => launch.prompt.startsWith('You are one of 3 reviewers.'))).toBe(true)
      })
    ))

  it('keeps a single seat by listing it alone', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const alone = defineLoop({
          ...loops.review,
          agents: { ...loops.review.agents, security: 'security-reviewer' },
          provide: Layer.succeed(ReviewSeats, [security])
        })

        const run = yield* testLoop(alone, { input: range, outputs: quietSecurity })

        expect(run.agentLaunches.map(launch => launch.prompt.split(' Follow')[0])).toEqual([
          'You are the only reviewer.'
        ])
      })
    ))

  it('leaves the Review it forks with its two seats, and resumes from its own journal', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const script = { input: range, outputs: quietSecurity }
        const first = yield* testLoop(forked, script)
        const resumed = yield* testLoop(forked, { ...script, journal: first.journal })

        expect(resumed.result).toEqual(first.result)
        expect(resumed.activities).toEqual([])

        const own = yield* testLoop(loops.review, script)

        expect(own.agentLaunches.map(launch => launch.agent).toSorted()).toEqual(['code-reviewer', 'quality-reviewer'])
      })
    ))

  it('replaces a seat by listing another of its name', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const own = defineLoop({
          ...loops.review,
          provide: Layer.succeed(ReviewSeats, [...reviewSeats, { ...security, name: 'quality' }])
        })

        const run = yield* testLoop(own, { input: range, outputs: panel() })

        expect(run.agentLaunches.map(launch => launch.step)).toEqual([
          'seated[code-review]/review',
          'seated[quality]/review'
        ])
        expect(run.agentLaunches[1]?.prompt).toContain('Follow your `security-and-hardening` skill')
      })
    ))
})

describe("the length limits on a review's agent-written text", () => {
  const seatSchema = () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* runReview(review, { input: range, outputs: panel() })

        const seat = run.agentLaunches.find(launch => launch.step === 'seated[code-review]/review')

        if (seat === undefined) throw new Error('The code-review seat never launched')

        return toJsonObject(seat.output)
      })
    )

  const seatOutput = (detail: string) => ({ summary: 'It can merge.', findings: [finding('minor', 'a.ts', 1, detail)] })

  it("a seat's brief bounds each finding's detail at 1,200 characters and its summary at 300", async () => {
    const schema = await seatSchema()

    expect(schema).toMatchObject({
      properties: {
        summary: { maxLength: 300 },
        findings: {
          items: {
            anyOf: [{ properties: { detail: { maxLength: 1200 } } }, { properties: { detail: { maxLength: 1200 } } }]
          }
        }
      }
    })
  })

  it('refuses a seat Output whose finding detail runs past 1,200 characters, naming the field', async () => {
    const schema = await seatSchema()

    expect(validateAgentOutput(schema, seatOutput('x'.repeat(1200)))).toEqual({ ok: true })

    const refused = validateAgentOutput(schema, seatOutput('x'.repeat(1201)))
    expect(refused.ok).toBe(false)
    expect(refused.ok ? '' : refused.message).toContain('/findings/0/detail')
  })

  it("still takes a check finding with a check's 8,000-character output tail in the Review's Output", () => {
    const outputTail = 'e'.repeat(8000)

    const output = {
      summary: 'A check fails.',
      findings: [
        {
          id: 'check: unit-tests',
          severity: 'blocker',
          file: '',
          line: 0,
          detail: [
            '`bun test` fails on the head and passes on the base.',
            'It printed:',
            '```',
            outputTail,
            '```'
          ].join('\n'),
          seats: ['verify']
        }
      ],
      followUps: [],
      verdicts: [],
      blocking: true,
      artifactId: 'Review findings'
    }

    const document = Schema.toJsonSchemaDocument(review.output)
    const schema = toJsonObject({ ...document.schema, $defs: document.definitions })

    expect(validateAgentOutput(schema, output)).toEqual({ ok: true })
  })
})

describe('a criterion the implementer answered after merge', () => {
  const head = 'c0ffee'.padEnd(40, '0')
  const listed = ['Password reset', 'SAML']

  const judging = (scope: Schema.Json | undefined, input: { readonly [field: string]: Schema.Json } = {}) =>
    Effect.gen(function* () {
      const asked: string[] = []

      const run = yield* runReview(review, {
        input: { changeRequestId: 'cr-123', afterMergeCriteria: ['Scales'], ...input },
        outputs: panel({ code: scope === undefined ? quiet : { ...quiet, scope } }),
        activities: {
          changeRequestRead: {
            pipeline: () =>
              Effect.succeed({
                head,
                status: 'success' as const,
                source: 'forge' as const,
                jobs: [],
                targetBranch: 'main'
              })
          },
          mergeChangeRequest: {
            approve: (request: { readonly head: string }) =>
              Effect.sync(() => {
                asked.push(request.head)

                return { approved: true as const, reviewId: 'review-1' }
              })
          }
        }
      })

      return { run, result: value(run.result), asked, prompt: prompts(run).code }
    })

  const prompts = (run: { readonly agentLaunches: readonly { readonly step: string; readonly prompt: string }[] }) => ({
    code: run.agentLaunches.find(launch => launch.step === 'seated[code-review]/review')?.prompt ?? ''
  })

  const notMet = { met: false, unmet: ['Scales'], criteria: [{ criterion: 'Scales', status: 'open' as const }] }

  it('numbers it alone for a Task without an Out of scope list, and asks for one of three judgements', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { prompt } = yield* judging(undefined, { metCriteria: ['Works'] })

        expect(prompt).toContain('1. Scales')
        expect(prompt).not.toContain('2. Works')
        expect(prompt).toContain('The implementer answered 1 after merge.')
        expect(prompt).toContain('The result of 1 shows only once the change is merged')
        expect(prompt).toContain('`afterMerge: true` to confirm')
        expect(prompt).toContain('`met: true` if it can be shown now')
        expect(prompt).toContain('or neither, if it is not done')
        expect(prompt).toContain('Judge 1 every time')

        const withList = yield* judging(undefined, { taskOutOfScope: listed, metCriteria: ['Works'] })

        expect(withList.prompt).toContain('1. Works\n2. Scales')
        expect(withList.prompt).toContain('The implementer answered 2 after merge, and the rest met.')
      })
    ))

  it('takes a confirmation as after merge, never unmet, and approves the change, with or without a list', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const input of [{}, { taskOutOfScope: listed }]) {
          const { result, asked } = yield* judging(
            { met: true, unmet: [], criteria: [{ criterion: 1, afterMerge: true }] },
            input
          )

          expect(result.scope).toEqual({
            met: true,
            unmet: [],
            criteria: [{ criterion: 'Scales', status: 'after_merge' as const }],
            afterMerge: ['Scales']
          })
          expect(result.findings).toEqual([])
          expect(asked).toEqual([head])
        }
      })
    ))

  it('takes met as met, with nothing after merge', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const input of [{}, { taskOutOfScope: listed }]) {
          const { result, asked } = yield* judging(
            { met: true, unmet: [], criteria: [{ criterion: 1, met: true }] },
            input
          )

          expect(result.scope).toEqual({
            met: true,
            unmet: [],
            criteria: [{ criterion: 'Scales', status: 'met' as const }]
          })
          expect(asked).toEqual([head])
        }
      })
    ))

  it('takes neither as not done, and no judgement or two that differ as unmet, approving nothing', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const input of [{}, { taskOutOfScope: listed }]) {
          const neither = yield* judging({ met: false, unmet: [], criteria: [{ criterion: 1 }] }, input)

          expect(neither.result.scope).toEqual(notMet)
          expect(neither.asked).toEqual([])

          const none = yield* judging({ met: true, unmet: [] }, input)

          expect(none.result.scope).toEqual({
            met: false,
            unmet: ['Scales'],
            criteria: [{ criterion: 'Scales', status: 'open' as const }]
          })
          expect(none.asked).toEqual([])

          const twoWays = yield* judging(
            {
              met: true,
              unmet: [],
              criteria: [
                { criterion: 1, afterMerge: true },
                { criterion: 1, met: true }
              ]
            },
            input
          )

          expect(twoWays.result.scope).toEqual(notMet)
          expect(twoWays.asked).toEqual([])

          const seatless = yield* judging(undefined, input)

          expect(seatless.result.scope).toMatchObject({ met: false, unmet: ['Scales'] })
          expect(seatless.asked).toEqual([])
        }
      })
    ))

  it('keeps a seat that calls the whole scope unmet unmet, though it confirms the criterion', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { result, asked } = yield* judging({
          met: false,
          unmet: [],
          criteria: [{ criterion: 1, afterMerge: true }]
        })

        expect(result.scope).toEqual({
          met: false,
          unmet: [],
          criteria: [{ criterion: 'Scales', status: 'after_merge' as const }],
          afterMerge: ['Scales']
        })
        expect(asked).toEqual([])
      })
    ))

  it('takes two judgements in one entry as two that differ, whichever they are', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const entry of [
          { criterion: 1, afterMerge: true, met: true },
          { criterion: 1, afterMerge: true, reported: true },
          { criterion: 1, afterMerge: true, outOfScope: 2 },
          { criterion: 1, met: true, reported: true },
          { criterion: 1, met: true, outOfScope: 2 }
        ]) {
          const { result, asked } = yield* judging(
            { met: true, unmet: [], criteria: [entry] },
            { taskOutOfScope: listed }
          )

          expect(result.scope).toEqual(notMet)
          expect(asked).toEqual([])
        }
      })
    ))

  it('takes a line in `reported` beside a confirmation or met verdict as a second judgement', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const input of [{}, { taskOutOfScope: listed }])
          for (const entry of [
            { criterion: 1, afterMerge: true },
            { criterion: 1, met: true }
          ]) {
            const { result, asked } = yield* judging(
              { met: true, unmet: [], reported: ['Scales'], criteria: [entry] },
              input
            )

            expect(result.scope).toEqual(notMet)
            expect(asked).toEqual([])
          }
      })
    ))

  it('ignores a confirmation of a criterion not answered after merge', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { result } = yield* judging(
          { met: true, unmet: [], criteria: [{ criterion: 1, afterMerge: true }] },
          { taskOutOfScope: listed, unmetCriteria: ['Works'], afterMergeCriteria: [] }
        )

        expect(result.scope).toEqual({ met: false, unmet: ['Works'] })
        expect(result.scope).not.toHaveProperty('afterMerge')
      })
    ))

  it('settles it by no waiver: one the seat reports is unmet, and taken out of `reported`', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { result, asked } = yield* judging(
          { met: true, unmet: [], reported: ['Scales'], criteria: [{ criterion: 1, reported: true }] },
          { taskOutOfScope: listed }
        )

        expect(result.scope).toEqual(notMet)
        expect(asked).toEqual([])

        const apart = yield* judging(
          { met: true, unmet: [], criteria: [{ criterion: 1, outOfScope: 2 }] },
          { taskOutOfScope: listed }
        )

        expect(apart.result.scope).toEqual(notMet)
        expect(apart.asked).toEqual([])
      })
    ))

  describe('in a fix round', () => {
    const fix = { reviewed: 'abc', taskOutOfScope: listed }

    it('keeps a confirmation it starts from until a round lists it unmet', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const kept = yield* judging(
            { met: true, unmet: [] },
            { ...fix, scope: { met: true, unmet: [], afterMerge: ['Scales'] } }
          )

          expect(kept.prompt).not.toContain('Judge 1 every time')
          expect(kept.prompt).toContain('An earlier round confirmed 1')
          expect(kept.result.scope).toEqual({ met: true, unmet: [], afterMerge: ['Scales'] })
          expect(kept.asked).toEqual([head])

          const carriedOnly = yield* judging(undefined, {
            ...fix,
            scope: { met: true, unmet: [], afterMerge: ['Scales'] }
          })

          expect(carriedOnly.result.scope).toEqual({ met: true, unmet: [], afterMerge: ['Scales'] })

          const gone = yield* judging(
            { met: false, unmet: [{ part: 'Scales', criterion: 1 }] },
            { ...fix, scope: { met: true, unmet: [], afterMerge: ['Scales'] } }
          )

          expect(gone.result.scope).toEqual(notMet)
          expect(gone.asked).toEqual([])

          // An implementer that now answers it met is not given it after merge, so nothing carries it.
          const answeredMet = yield* judging(
            { met: true, unmet: [] },
            {
              ...fix,
              afterMergeCriteria: [],
              metCriteria: ['Scales'],
              scope: { met: true, unmet: [], afterMerge: ['Scales'] }
            }
          )

          expect(answeredMet.result.scope).toEqual({ met: true, unmet: [] })
        })
      ))

    it('takes a line in `reported` as judging a confirmation it starts from otherwise, never as a waiver', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { result, asked } = yield* judging(
            { met: false, unmet: [], reported: ['Scales'] },
            { ...fix, scope: { met: true, unmet: [], afterMerge: ['Scales'] } }
          )

          expect(result.scope).toEqual(notMet)
          expect(asked).toEqual([])

          const carriedReport = yield* judging(
            { met: true, unmet: [] },
            { ...fix, scope: { met: true, unmet: [], reported: ['Scales'], afterMerge: ['Scales'] } }
          )

          expect(carriedReport.result.scope).toEqual({ met: true, unmet: [], afterMerge: ['Scales'] })
        })
      ))

    it('tells the seat a confirmation stands, that it may still judge it met, and never to waive it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { prompt } = yield* judging(undefined, {
            ...fix,
            scope: {
              met: false,
              unmet: ['Docs'],
              outOfScope: [{ part: 'Scales', item: 'SAML' }],
              afterMerge: ['Scales']
            }
          })

          expect(prompt).toContain('Judge one again only to give `met: true`')
          expect(prompt).toContain('but never either for one answered after merge')
          expect(prompt).not.toContain('- Scales (Out of scope: SAML)')
        })
      ))

    it('asks again for one the scope it starts from has not confirmed, never as found not done', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const { prompt } = yield* judging(undefined, { ...fix, scope: { met: true, unmet: [] } })

          expect(prompt).toContain('Judge 1 every time')
          expect(prompt).not.toContain('An earlier round found 1 not done')
          expect(prompt).not.toContain('An earlier round confirmed 1')
        })
      ))

    it('lists unmet one it starts from in `reported` or `outOfScope` when the seat does not judge it', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const scope of [
            { met: true, unmet: [], reported: ['Scales'] },
            { met: true, unmet: [], outOfScope: [{ part: 'Scales', item: 'SAML' }] }
          ]) {
            const { result, asked } = yield* judging({ met: true, unmet: [] }, { ...fix, scope })

            expect(result.scope).toEqual(notMet)
            expect(result.scope).not.toHaveProperty('reported')
            expect(result.scope).not.toHaveProperty('outOfScope')
            expect(asked).toEqual([])
          }
        })
      ))
  })
})

describe('a finding blocks only for what it names it breaks', () => {
  const promise = 'A Review blocks only for what it names'
  const description = 'Reviewers raise blockers against rules they write themselves.'
  const taskCriteria = ['A seat major without a basis is a minor', 'A gap never holds the change']
  const [first = '', second = ''] = taskCriteria
  const crHead = 'c0ffee'.padEnd(40, '0')

  const approving = () => {
    const asked: string[] = []

    return {
      asked,
      activities: {
        changeRequestRead: {
          pipeline: () =>
            Effect.succeed({
              head: crHead,
              status: 'success' as const,
              source: 'forge' as const,
              jobs: [],
              targetBranch: 'main'
            })
        },
        mergeChangeRequest: {
          approve: (request: { readonly head: string }) =>
            Effect.sync(() => {
              asked.push(request.head)

              return { approved: true as const, reviewId: 'review-1' }
            })
        }
      }
    }
  }

  const reviewed = (seats: Parameters<typeof panel>[0], input: { readonly [field: string]: Schema.Json } = {}) =>
    runReview(review, { input: { ...range, taskCriteria, ...input }, outputs: panel(seats) })

  const seat = (findings: readonly Schema.Json[], extra: { readonly [field: string]: Schema.Json } = {}) => ({
    summary: 'Seen.',
    findings: [...findings],
    ...extra
  })

  const raw = (
    severity: Finding['severity'],
    detail: string,
    given: { readonly [field: string]: Schema.Json } = {}
  ) => ({
    severity,
    file: 'src/x.ts',
    line: 1,
    detail,
    ...given
  })

  it('reports a seat blocker or major with no basis, or a blank citation, as a minor with its detail', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const given of [{}, { basis: 'rule', cites: '  ' }, { basis: 'security' }]) {
          const run = yield* reviewed({ code: seat([raw('major', 'Prefer a map here', given)]) })

          expect(value(run.result)).toMatchObject({
            blocking: false,
            findings: [{ id: 'src/x.ts:1', severity: 'minor', detail: 'Prefer a map here' }]
          })
          expect(value(run.result).findings[0]).not.toHaveProperty('basis')
        }

        const blocker = yield* reviewed({ code: seat([raw('blocker', 'Must not ship')]) })

        expect(value(blocker.result)).toMatchObject({ blocking: false, findings: [{ severity: 'minor' }] })
      })
    ))

  it('keeps a seat major that cites a rule a repository file states, and blocks on it', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const rule = { basis: 'rule', cites: 'AGENTS.md: run the generators after changing API contracts' }
        const run = yield* reviewed({ code: seat([raw('major', 'The contracts are stale', rule)]) })

        expect(value(run.result)).toMatchObject({
          blocking: true,
          findings: [{ severity: 'major', ...rule }]
        })
      })
    ))

  it('reports a major citing the Promise as a criterion as a minor, and keeps one citing a criterion Kitman gave', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const onPromise = yield* reviewed({
          code: seat([raw('major', 'Blocks for an unnamed reason', { basis: 'criterion', cites: promise })])
        })

        expect(value(onPromise.result)).toMatchObject({ blocking: false, findings: [{ severity: 'minor' }] })

        const onCriterion = yield* reviewed({
          code: seat([raw('major', 'A bare major still blocks', { basis: 'criterion', cites: ` ${first}\n` })])
        })

        expect(value(onCriterion.result)).toMatchObject({
          blocking: true,
          findings: [{ severity: 'major', basis: 'criterion', cites: first }]
        })
      })
    ))

  it('tells every seat a blocker or major needs one of four bases, and that the Promise, description and brief are none', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* reviewed({})

        for (const launch of run.agentLaunches) {
          expect(launch.prompt).toContain('only when it breaks one of these, given as `basis` with `cites`')

          for (const basis of ['criterion', 'rule', 'regression', 'security'])
            expect(launch.prompt).toContain(`- \`${basis}\`:`)
          expect(launch.prompt).toContain('The Promise, the title and the description are not acceptance criteria.')
          expect(launch.prompt).toContain('A constraint or instruction in your own brief is no basis.')
          expect(launch.prompt).toContain('Anything else is a minor, however sure you are')
        }
      })
    ))

  it('merges two seats on one line into the based major, with its basis and citation', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const security = { basis: 'security', cites: 'Any user reads another Workspace' } as const

        const run = yield* reviewed({
          code: seat([raw('blocker', 'Feels unsafe')]),
          quality: seat([raw('major', 'Serves one Workspace to another', security)])
        })

        expect(value(run.result).findings).toEqual([
          {
            id: 'src/x.ts:1',
            severity: 'major',
            file: 'src/x.ts',
            line: 1,
            detail: 'Serves one Workspace to another',
            ...security,
            seats: ['code-review', 'quality'],
            blockingSeats: ['quality']
          }
        ])
      })
    ))

  describe('an earlier finding', () => {
    const unbased: MergedFinding = {
      id: 'src/cache.ts:40',
      severity: 'blocker',
      file: 'src/cache.ts',
      line: 40,
      detail: 'The key ignores the locale',
      seats: ['code-review']
    }

    const following = (followUps: readonly Schema.Json[], finding: MergedFinding = unbased) =>
      reviewed(
        { code: seat([], { followUps: [...followUps] }), quality: seat([], { followUps: [...followUps] }) },
        { earlier: [finding] }
      )

    it('is a minor once every seat says only still_there of a blocker with no basis', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* following([{ id: unbased.id, status: 'still_there' }])

          expect(value(run.result)).toMatchObject({
            blocking: false,
            findings: [{ id: unbased.id, severity: 'minor', detail: unbased.detail }],
            followUps: [{ id: unbased.id, status: 'still_there' }]
          })
          expect(earlierPromptOf(run)).toContain('give on its entry the `basis` and `cites` it breaks')
        })
      ))

    it('stays a blocker with the basis a follow-up gives', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const regression = { basis: 'regression', cites: 'A cached page served each locale at the base' }
          const run = yield* following([{ id: unbased.id, status: 'still_there', ...regression }])

          expect(value(run.result)).toMatchObject({
            blocking: true,
            findings: [{ id: unbased.id, severity: 'blocker', ...regression }]
          })
        })
      ))

    it('stays a minor when a follow-up raises it to a major with a blank citation', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const minor: MergedFinding = { ...unbased, severity: 'minor' }

          const run = yield* following(
            [{ id: minor.id, status: 'still_there', severity: 'major', basis: 'rule', cites: '' }],
            minor
          )

          expect(value(run.result)).toMatchObject({ blocking: false, findings: [{ severity: 'minor' }] })
        })
      ))

    it('citing a criterion the Task no longer has is a minor, its line a gap, whatever the seats say', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const removed = 'Prints the totals'
          const cited: MergedFinding = { ...unbased, severity: 'major', basis: 'criterion', cites: removed }

          for (const followUps of [[{ id: cited.id, status: 'still_there' }], []]) {
            const run = yield* reviewed(
              {
                code: seat([], { followUps: [...followUps] }),
                quality: seat([], { followUps: [...followUps] })
              },
              { earlier: [cited], scope: { met: false, unmet: [removed] } }
            )

            const result = value(run.result)

            expect(result).toMatchObject({
              blocking: false,
              findings: [{ id: cited.id, severity: 'minor', detail: cited.detail }, { id: `gap: ${removed}` }],
              scope: { met: true, unmet: [], gaps: [removed] }
            })
            expect(result.findings[0]).not.toHaveProperty('basis')
          }
        })
      ))
  })

  describe('the scope', () => {
    const scoped = (unmet: readonly Schema.Json[], input: { readonly [field: string]: Schema.Json } = {}) =>
      reviewed({ code: seat([], { scope: { met: unmet.length === 0, unmet: [...unmet] } }) }, input)

    it('takes a plain line as a gap, a minor that leaves the scope met, and approves a ChangeRequest', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const approval = approving()

          const run = yield* runReview(review, {
            input: { changeRequestId: 'cr-123', taskCriteria },
            outputs: panel({ code: seat([], { scope: { met: false, unmet: ['The report reads well'] } }) }),
            activities: approval.activities
          })

          const result = value(run.result)

          expect(result.scope).toMatchObject({ met: true, unmet: [], gaps: ['The report reads well'] })
          expect(result.findings).toMatchObject([{ id: 'gap: The report reads well', severity: 'minor' }])
          expect(result.blocking).toBe(false)
          expect(approval.asked).toEqual([crHead])
          expect(result.approval).toEqual({ head: crHead, approved: true })
        })
      ))

    it("holds a quoted criterion unmet in the Task's words, as a scope finding citing it, and a plain line as a gap", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* scoped([
            { part: 'Majors still block', quotes: `  ${first.replaceAll(' ', '\n  ')} ` },
            'Reads well'
          ])

          const { scope } = value(run.result)

          expect(scope).toMatchObject({ met: false, unmet: [first], gaps: ['Reads well'] })
          expect(scopeFindings(scope)).toEqual([
            expect.objectContaining({ id: `scope: ${first}`, severity: 'blocker', basis: 'criterion', cites: first })
          ])
          expect(value(run.result).blocking).toBe(false)
          expect(value(run.result).summary).toBe('Not ready: the change does not yet do what was asked.')
        })
      ))

    it('takes a quote of the Promise or a sentence of the description as a gap, and the scope stays met', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const quotes of [promise, description]) {
            const approval = approving()

            const run = yield* runReview(review, {
              input: { changeRequestId: 'cr-123', taskCriteria },
              outputs: panel({ code: seat([], { scope: { met: false, unmet: [{ part: quotes, quotes }] } }) }),
              activities: approval.activities
            })

            expect(value(run.result).scope).toMatchObject({ met: true, unmet: [], gaps: [quotes] })
            expect(value(run.result).findings).toMatchObject([{ id: `gap: ${quotes}`, severity: 'minor' }])
            expect(approval.asked).toEqual([crHead])
          }
        })
      ))

    it("takes a quote as a gap without the Task's criteria, and every line as one with an empty list", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const unlisted = yield* runReview(review, {
            input: range,
            outputs: panel({ code: seat([], { scope: { met: false, unmet: [{ part: first, quotes: first }] } }) })
          })

          expect(value(unlisted.result).scope).toEqual({ met: true, unmet: [], gaps: [first] })

          const none = yield* scoped([{ part: first, quotes: first }, 'Reads well'], { taskCriteria: [] })

          expect(value(none.result).scope).toMatchObject({ met: true, unmet: [], gaps: [first, 'Reads well'] })
          expect(promptOf(none)).toContain('None: the Task has no acceptance criteria.')
        })
      ))

    it("takes a numbered line the caller gave that is none of the Task's criteria as a gap, and as unmet without them", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const judging = (input: { readonly [field: string]: Schema.Json }) =>
            runReview(review, {
              input: { ...range, taskOutOfScope: ['SAML'], unmetCriteria: [description], ...input },
              outputs: panel({ code: seat([], { scope: { met: false, unmet: [], criteria: [{ criterion: 1 }] } }) })
            })

          const given = yield* judging({ taskCriteria })
          const result = value(given.result)

          expect(result.scope).toMatchObject({
            met: true,
            unmet: [],
            gaps: [description],
            criteria: [{ criterion: description, status: 'gap' }]
          })
          expect(scopeFindings(result.scope)).toEqual([])
          expect(result.findings).toMatchObject([{ id: `gap: ${description}`, severity: 'minor' }])

          const unlisted = yield* judging({})

          expect(value(unlisted.result).scope).toEqual({
            met: false,
            unmet: [description],
            criteria: [{ criterion: description, status: 'open' }]
          })
        })
      ))

    it('names one of two criteria that differ by a line break by its own text, and both by a collapsed one', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const twins = ['Keeps the totals\nin cents', 'Keeps the totals in cents']
          const [broken = ''] = twins

          const one = yield* scoped([{ part: 'Totals', quotes: broken }], { taskCriteria: twins })

          expect(value(one.result).scope).toMatchObject({ unmet: [broken] })

          const both = yield* scoped([{ part: 'Totals', quotes: 'Keeps  the totals\n in cents' }], {
            taskCriteria: twins
          })

          expect(value(both.result).scope).toMatchObject({ unmet: twins })
        })
      ))

    it("lists the Task's criteria for the scope seat and asks for a quote of one with no number", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* scoped([])

          expect(promptOf(run)).toContain(
            `The Task's acceptance criteria, as Kitman gives them:\n- ${first}\n- ${second}`
          )
          expect(promptOf(run)).toContain('give it in `unmet` as `{ part, quotes }`')
        })
      ))
  })

  describe('the record that the scope was judged', () => {
    it('is set when the scope seat judged the criteria Kitman gave, with the head it read', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* reviewed({ code: seat([], { scope: { met: true, unmet: [] } }) })

          expect(value(run.result).scope).toEqual({ met: true, unmet: [], ...judgedOn(taskCriteria) })
        })
      ))

    it('leaves out a required criterion the scope seat did not judge, which the program filled in as unmet', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const run = yield* reviewed(
            { code: seat([], { scope: { met: true, unmet: [] } }) },
            { taskOutOfScope: ['SAML'], unmetCriteria: [second] }
          )

          expect(value(run.result).scope).toMatchObject({ met: false, unmet: [second], ...judgedOn([first]) })
        })
      ))

    it('is not set on a carried scope, one built only from an unjudged criterion, or without the criteria', () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const given = { met: false, unmet: [first], judged: { head: 'old', criteria: taskCriteria } }
          const carried = yield* reviewed({}, { reviewed: 'reviewed-head', scope: given })

          expect(value(carried.result).scope).toEqual({ met: false, unmet: [first] })

          const unjudged = yield* reviewed({}, { taskOutOfScope: ['SAML'], unmetCriteria: [second] })

          expect(value(unjudged.result).scope).toEqual({ met: false, unmet: [second] })

          const unlisted = yield* runReview(review, {
            input: { ...range, reviewed: 'reviewed-head', scope: given },
            outputs: panel({ code: seat([], { scope: { met: true, unmet: [] } }) })
          })

          expect(value(unlisted.result).scope).toEqual({ met: true, unmet: [] })
        })
      ))
  })
})

describe('a Review of a Task that was split', () => {
  const kept = 'Prints totals'
  const moved = 'Emails the totals'
  const taskCriteria = [kept, moved]
  const taskSplit = [{ criteria: [moved], taskId: 'task-9', taskKey: 'KIT-9' }]
  const crHead = 'c0ffee'.padEnd(40, '0')

  const seat = (scope: Schema.Json, findings: readonly Schema.Json[] = []) => ({
    summary: 'Seen.',
    findings: [...findings],
    scope
  })

  const reviewed = (
    scope: Schema.Json,
    input: { readonly [field: string]: Schema.Json } = {},
    findings: readonly Schema.Json[] = []
  ) =>
    runReview(review, { input: { ...range, taskCriteria, ...input }, outputs: panel({ code: seat(scope, findings) }) })

  it('reports the moved criteria, tells the scope seat where they went, and drops one the seat gives as unmet', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const unmet of [[moved], [{ part: 'Emails', quotes: moved }]]) {
          const run = yield* reviewed({ met: false, unmet }, { taskSplit }, [
            { severity: 'major', file: 'src/x.ts', line: 1, detail: 'No email', basis: 'criterion', cites: moved }
          ])

          const result = value(run.result)

          expect(result.scope).toMatchObject({ met: true, unmet: [], reported: [moved] })
          expect(result.findings).toMatchObject([{ severity: 'minor' }])
          expect(promptOf(run)).toContain(
            `These acceptance criteria of the Task moved to another Task:\n- ${moved} (KIT-9)`
          )
          expect(promptOf(run)).toContain('are not part of this change')
        }
      })
    ))

  it('takes a line restating a moved criterion in the words of the description as a gap, and approves', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const restated = 'The totals reach the team by email'
        const asked: string[] = []

        const run = yield* runReview(review, {
          input: { changeRequestId: 'cr-123', taskCriteria, taskSplit },
          outputs: panel({ code: seat({ met: false, unmet: [restated] }) }),
          activities: {
            changeRequestRead: {
              pipeline: () =>
                Effect.succeed({
                  head: crHead,
                  status: 'success' as const,
                  source: 'forge' as const,
                  jobs: [],
                  targetBranch: 'main'
                })
            },
            mergeChangeRequest: {
              approve: (request: { readonly head: string }) =>
                Effect.sync(() => {
                  asked.push(request.head)

                  return { approved: true as const, reviewId: 'review-1' }
                })
            }
          }
        })

        const result = value(run.result)

        expect(result.scope).toMatchObject({ met: true, unmet: [], gaps: [restated], reported: [moved] })
        expect(result.findings).toMatchObject([{ id: `gap: ${restated}`, severity: 'minor' }])
        expect(asked).toEqual([crHead])
        expect(result.approval).toEqual({ head: crHead, approved: true })
      })
    ))

  it('drops nothing as moved without taskSplit', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* reviewed({ met: false, unmet: [{ part: 'Emails', quotes: moved }] })

        expect(value(run.result).scope).toMatchObject({ met: false, unmet: [moved] })
        expect(value(run.result).scope?.reported).toBeUndefined()
      })
    ))

  it('takes no report of a criterion a split asked as put out of scope, and keeps that of another', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const other = 'Works offline'
        const criteria = [kept, moved, other]
        const given = { taskCriteria: criteria, taskSplitAsked: [moved] }

        const byLine = yield* reviewed({ met: true, unmet: [], reported: [moved, other] }, given)

        expect(value(byLine.result).scope).toMatchObject({ met: true, reported: [other] })
        expect(value(byLine.result).scope?.reported).not.toContain(moved)

        const numbered = yield* reviewed(
          {
            met: true,
            unmet: [],
            criteria: [
              { criterion: 1, reported: true },
              { criterion: 2, reported: true }
            ]
          },
          { ...given, taskOutOfScope: ['SAML'], unmetCriteria: [moved, other] }
        )

        const scope = value(numbered.result).scope

        expect(scope).toMatchObject({ met: false, unmet: [moved], reported: [other] })
        expect(scope?.reported).not.toContain(moved)
        expect(promptOf(numbered)).toContain(
          'A split of these acceptance criteria was asked and no Task took them:\n- ' + moved
        )
      })
    ))

  it('numbers the criteria of a split no Task took without an Out of scope list, and settles one only by a met judgement', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const [first, second, third] = ['Emails the totals', 'Faxes the totals', 'Posts the totals']
        const unsplitCriteria = [first, second, third]
        const given = { taskCriteria: unsplitCriteria, unsplitCriteria }

        const run = yield* reviewed(
          {
            met: true,
            unmet: [],
            reported: [third],
            criteria: [
              { criterion: 1, met: true },
              { criterion: 3, reported: true }
            ]
          },
          given
        )

        const scope = value(run.result).scope

        expect(promptOf(run)).toContain(`1. ${first}\n2. ${second}\n3. ${third}`)
        expect(promptOf(run)).toContain('Judge 1, 2, 3 every time')
        expect(scope?.criteria).toContainEqual({ criterion: first, status: 'met' })
        expect(scope?.met).toBe(false)
        expect([...(scope?.unmet ?? [])].toSorted()).toEqual([second, third].toSorted())
        expect(scope?.reported).toBeUndefined()

        const apart = yield* reviewed(
          {
            met: true,
            unmet: [],
            criteria: [
              { criterion: 1, outOfScope: 1 },
              { criterion: 2, met: true },
              { criterion: 3, met: true }
            ]
          },
          { ...given, taskOutOfScope: ['SAML'] }
        )

        expect(value(apart.result).scope).toMatchObject({ met: false, unmet: [first] })
        expect(value(apart.result).scope?.outOfScope).toBeUndefined()

        for (const part of [first, 'Emails  the\ntotals']) {
          const byPart = yield* reviewed(
            {
              met: true,
              unmet: [{ part, outOfScope: 1 }],
              criteria: [
                { criterion: 2, met: true },
                { criterion: 3, met: true }
              ]
            },
            { ...given, taskOutOfScope: ['SAML'] }
          )

          expect(value(byPart.result).scope).toMatchObject({ met: false, unmet: [first] })
          expect(value(byPart.result).scope?.outOfScope).toBeUndefined()
          expect(value(byPart.result).scope?.criteria).not.toContainEqual(
            expect.objectContaining({ criterion: first, status: 'out_of_scope' })
          )
        }

        const carried = yield* reviewed(
          {
            met: true,
            unmet: [],
            criteria: [
              { criterion: 2, met: true },
              { criterion: 3, met: true }
            ]
          },
          {
            ...given,
            taskOutOfScope: ['SAML'],
            reviewed: 'reviewed-head',
            scope: { met: true, unmet: [], outOfScope: [{ part: first, item: 'SAML' }], reported: [first] }
          }
        )

        expect(value(carried.result).scope).toMatchObject({ met: false, unmet: [first] })
        expect(value(carried.result).scope?.outOfScope).toBeUndefined()
        expect(value(carried.result).scope?.reported).toBeUndefined()
      })
    ))

  it('of two criteria that differ by a line break, waives only the one that moved', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const twins = ['Keeps the totals\nin cents', 'Keeps the totals in cents']
        const [broken = '', flat = ''] = twins
        const given = { taskCriteria: twins, taskSplit: [{ criteria: [broken], taskKey: 'KIT-9' }] }

        const exact = yield* reviewed({ met: false, unmet: [{ part: 'Cents', quotes: flat }] }, given)

        expect(value(exact.result).scope).toMatchObject({ met: false, unmet: [flat] })

        const collapsed = yield* reviewed(
          { met: false, unmet: [{ part: 'Cents', quotes: 'Keeps  the totals\n in cents' }] },
          given
        )

        expect(value(collapsed.result).scope).toMatchObject({ met: false, unmet: [flat], reported: [broken] })
      })
    ))
})

const promptOf = (run: { readonly agentLaunches: readonly { readonly step: string; readonly prompt: string }[] }) =>
  run.agentLaunches.find(launch => launch.step === 'seated[code-review]/review')?.prompt ?? ''

const earlierPromptOf = promptOf

describe('a finding on a Surface', () => {
  const page = { kind: 'surface', surface: 'web', target: 'settings', variant: 'phone-dark' } as const

  const observed = (severity: Finding['severity'], check: 'tool_failed' | 'not_found', variant: string) => ({
    severity,
    subject: { ...page, variant, check },
    detail: `The capture ended in ${check}`,
    basis: { kind: 'observed' as const, surface: 'web', target: 'settings', variant, cause: check, runFiles: [] }
  })

  const clipped = (severity: Finding['severity'], name: string) => ({
    severity,
    subject: {
      ...page,
      check: 'judged' as const,
      defect: { kind: 'clipping' as const, element: { role: 'button', name } }
    },
    detail: `${name} is clipped`,
    ...based
  })

  const idOf = (name: string) => `surface:web/settings/phone-dark/judged/clipping/button/${name}`

  /** A Review of findings the program gives beside its reviewers', as `judged` merges them. */
  const looking = (findings: readonly Finding[]) =>
    defineLoop({
      id: 'looking',
      title: 'Looking',
      input: Schema.Struct({}),
      output: Reviewed,
      agents: {},
      checkout: 'none',
      capabilities: ['approve_change_request'],
      run: () =>
        judged({
          input: range,
          range: new Ranged(range),
          checks: new Checked({ failing: [], notRun: [] }),
          outputs: [
            { seat: 'code-review', output: quiet },
            { seat: 'look', output: { summary: 'Looked.', findings } }
          ]
        })
    })

  const lookedAt = (findings: readonly Finding[]) =>
    Effect.map(testLoop(looking(findings), { input: {} }), run => value(run.result))

  const severities = (findings: readonly MergedFinding[]) => findings.map(({ id, severity }) => [id, severity])

  it('stays its own finding at its severity in the review merge, by variant, check and element', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const result = yield* lookedAt([
          observed('major', 'tool_failed', 'phone-dark'),
          observed('blocker', 'not_found', 'desktop'),
          clipped('major', 'Save'),
          clipped('minor', 'Cancel')
        ])

        expect(severities(result.findings)).toEqual([
          ['surface:web/settings/desktop/not_found', 'blocker'],
          ['surface:web/settings/phone-dark/tool_failed', 'major'],
          [idOf('Save'), 'major'],
          [idOf('Cancel'), 'minor']
        ])
        expect(result.blocking).toBe(true)
        expect(result.findings[1]).toEqual({
          ...observed('major', 'tool_failed', 'phone-dark'),
          id: 'surface:web/settings/phone-dark/tool_failed',
          seats: ['look']
        })
      })
    ))

  it('keeps an observed major major, and takes a judged one no rule founds as a minor', () => {
    const seen = observed('major', 'tool_failed', 'phone-dark')
    const { basis: _, cites: _cites, ...unfounded } = clipped('major', 'Save')
    const regression = { ...unfounded, basis: 'regression' as const, cites: 'It fitted before' }
    const none = new Set<string>()

    expect(groundedSeat(seen, [], none)).toEqual(seen)
    expect(groundedSeat(clipped('major', 'Save'), [], none)).toEqual(clipped('major', 'Save'))
    expect(groundedSeat(unfounded, [], none)).toEqual({ ...unfounded, severity: 'minor' })
    expect(groundedSeat(regression, [], none)).toEqual({ ...unfounded, severity: 'minor' })
  })

  it('is refused from an agent with an observed basis, or with a file and line too', () => {
    const { schema } = Schema.toJsonSchemaDocument(Schema.toCodecJson(SeatOutput))

    const answer = (given: Schema.Json) =>
      validateAgentOutput(toJsonObject(schema), toJsonObject({ summary: 'Looked.', findings: [given] })).ok

    const onLine = finding('major', 'src/a.ts', 1, 'Broken')
    const seen = observed('major', 'tool_failed', 'phone-dark')

    expect(answer(onLine)).toBe(true)
    expect(answer(clipped('major', 'Save'))).toBe(true)
    expect(answer(seen)).toBe(false)
    expect(answer({ ...clipped('major', 'Save'), basis: seen.basis })).toBe(false)
    expect(answer({ ...onLine, basis: seen.basis })).toBe(false)
    expect(answer({ ...clipped('major', 'Save'), ...onLine })).toBe(false)
  })

  it('stays open at its severity whatever a reviewer says of it, until its rebuttal is accepted', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const open = mergeFindings({ look: [clipped('major', 'Save'), observed('major', 'not_found', 'desktop')] })
        const [save = '', missing = ''] = open.map(({ id }) => id)

        const run = yield* runReview(review, {
          input: {
            ...range,
            earlier: open,
            reviewed: 'reviewed-head',
            rebuttals: [{ findingId: save, reason: 'It scrolls' }]
          },
          outputs: panel({
            code: {
              ...quiet,
              followUps: open.map(({ id }) => ({
                id,
                status: id === save ? 'still_there' : 'fixed',
                severity: 'minor'
              })),
              verdicts: [{ findingId: save, accepted: true }]
            }
          })
        })

        expect(severities(value(run.result).findings)).toEqual([[missing, 'major']])
        expect(value(run.result).followUps).toEqual([])

        const prompt = run.agentLaunches[0]?.prompt

        expect(prompt).toContain(`- ${save} (major): Save is clipped`)
        expect(prompt).toContain('give no `followUps` entry for one')
        expect(prompt).not.toContain('Give each as a `followUps` entry')
      })
    ))
})

describe('earlier findings and withdrawn rebuttals (KIT-888)', () => {
  const decodeArtifactData = Schema.decodeUnknownSync(
    Schema.Struct({
      findings: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          earlier: Schema.optionalKey(
            Schema.Struct({
              findingRef: Schema.String,
              verdict: Schema.Literals(['duplicate_of', 'related', 'distinct']),
              link: Schema.String,
              fate: Schema.Literals(['dismissed', 'fixed', 'open', 'unknown', 'not-found'])
            })
          )
        })
      ),
      withdrawn: Schema.optionalKey(Schema.Array(Schema.Struct({ findingId: Schema.String, reason: Schema.String })))
    })
  )

  const repoContext = (repoBindingId = 'repo-a', rootRunId = 'root-current') => ({
    repository: {
      repoBinding: {
        id: repoBindingId,
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: 'repo-a'
      },
      defaultBranch: 'main'
    },
    rootRunId
  })

  it('calls similar with repoBindingId and excludeRootRunId, gives same-repo candidates to earlier-findings, and stores/posts raised before with link and fate', async () => {
    const storedArtifacts: { readonly text: string; readonly data?: Schema.Json | undefined }[] = []
    const postedComments: string[] = []
    const similarRequests: unknown[] = []
    const fateRequests: unknown[] = []

    const sameRepoItem = {
      kind: 'review_finding' as const,
      id: 'art-same:src/auth.ts:10',
      title: 'Missing timeout guard on login',
      owner: { kind: 'team' as const, teamId: 'team-1' },
      link: '/runs/r-old?artifact=art-same#finding-src%2Fauth.ts%3A10',
      matchedBy: 'both' as const,
      rank: 1
    }

    const otherRepoItem = {
      kind: 'review_finding' as const,
      id: 'art-other:src/auth.ts:99',
      title: 'Closer finding in another repo',
      owner: { kind: 'team' as const, teamId: 'team-1' },
      link: '/runs/r-other?artifact=art-other#finding-src%2Fauth.ts%3A99',
      matchedBy: 'both' as const,
      rank: 1
    }

    const run = await Effect.runPromise(
      testLoop(review, {
        input: { changeRequestId: 'cr-1', next: 'Post to the ChangeRequest' },
        context: repoContext('repo-a', 'root-cur'),
        outputs: {
          ...panel({
            code: {
              summary: 'One blocker.',
              findings: [finding('blocker', 'src/auth.ts', 12, 'Missing timeout guard on login')],
              scope: { met: true, unmet: [] }
            }
          }),
          'judged/earlier-findings': {
            'src/auth.ts:12': { findingRef: sameRepoItem.id, verdict: 'duplicate_of' }
          }
        },
        activities: {
          similar: {
            run: request => {
              similarRequests.push(request)
              const items = request.filter?.repoBindingId === 'repo-a' ? [sameRepoItem] : [otherRepoItem, sameRepoItem]

              return Effect.succeed({
                items,
                mode: 'hybrid' as const,
                pageInfo: { limit: 24, hasNextPage: false as const }
              })
            }
          },
          findingFates: {
            run: request => {
              fateRequests.push(request)

              return Effect.succeed({
                fates: [{ ref: sameRepoItem.id, fate: 'dismissed' as const }]
              })
            }
          },
          artifact: {
            run: request => {
              storedArtifacts.push({
                text: request.text,
                data: request.data
              })

              return Effect.succeed({ artifactId: 'art-new' })
            }
          },
          comment: {
            run: request => {
              postedComments.push(request.body)

              return Effect.undefined
            }
          }
        }
      })
    )

    expect(similarRequests).toEqual([
      {
        scope: 'workspace',
        to: { text: 'Missing timeout guard on login' },
        kinds: ['review_finding'],
        filter: { repoBindingId: 'repo-a', excludeRootRunId: 'root-cur' }
      }
    ])

    const earlierLaunch = run.agentLaunches.find(launch => launch.step === 'judged/earlier-findings')

    expect(earlierLaunch?.prompt).toContain(sameRepoItem.id)
    expect(earlierLaunch?.prompt).not.toContain(otherRepoItem.id)

    expect(fateRequests).toEqual([{ refs: [sameRepoItem.id] }])

    const out = value(run.result)

    expect(out.blocking).toBe(true)
    expect(storedArtifacts[0]?.text).toContain('raised before')
    expect(storedArtifacts[0]?.text).toContain(sameRepoItem.link)
    expect(storedArtifacts[0]?.text).toContain('dismissed')

    const artifactData = decodeArtifactData(storedArtifacts[0]?.data)

    expect(artifactData.findings[0]?.earlier).toEqual({
      findingRef: sameRepoItem.id,
      verdict: 'duplicate_of',
      link: sameRepoItem.link,
      fate: 'dismissed'
    })

    expect(postedComments[0]).toContain('raised before')
    expect(postedComments[0]).toContain(sameRepoItem.link)
    expect(postedComments[0]).toContain('dismissed')
  })

  it('refuses a verdict naming a non-candidate via schema validation', () => {
    const schema = earlierFindingsOutputSchema([
      {
        finding: {
          id: 'src/a.ts:1',
          severity: 'major',
          file: 'src/a.ts',
          line: 1,
          detail: 'detail',
          seats: ['code-review']
        },
        candidates: [
          {
            kind: 'review_finding',
            id: 'art-1:src/a.ts:1',
            title: 'Earlier',
            owner: { kind: 'workspace' },
            link: '/runs/r1',
            matchedBy: 'lexical',
            rank: 1
          }
        ]
      }
    ])

    const decode = Schema.decodeUnknownSync(schema)

    expect(decode({ 'src/a.ts:1': { findingRef: 'art-1:src/a.ts:1', verdict: 'related' } })).toEqual({
      'src/a.ts:1': { findingRef: 'art-1:src/a.ts:1', verdict: 'related' }
    })

    expect(() => decode({ 'src/a.ts:1': { findingRef: 'art-other:src/b.ts:9', verdict: 'duplicate_of' } })).toThrow()
  })

  it('continues unchanged without earlier marks when earlier-findings fails or times out', async () => {
    const storedArtifacts: { readonly text: string; readonly data?: Schema.Json | undefined }[] = []

    const run = await Effect.runPromise(
      testLoop(review, {
        input: range,
        context: repoContext('repo-a', 'root-cur'),
        outputs: {
          ...panel({
            code: {
              summary: 'One minor.',
              findings: [finding('minor', 'src/b.ts', 5, 'Small cleanup')]
            }
          }),
          'judged/earlier-findings': scriptedFailure('timed out')
        },
        activities: {
          artifact: {
            run: request => {
              storedArtifacts.push({
                text: request.text,
                data: request.data
              })

              return Effect.succeed({ artifactId: 'art-fallback' })
            }
          }
        },
        hostSteps: {
          'judged/similar-finding-1': {
            items: [
              {
                kind: 'review_finding' as const,
                id: 'art-1:src/b.ts:5',
                title: 'Old cleanup',
                owner: { kind: 'workspace' as const },
                link: '/runs/old',
                matchedBy: 'lexical' as const,
                rank: 1
              }
            ],
            mode: 'lexical_only' as const,
            lexicalReason: 'no_embedder' as const,
            pageInfo: { limit: 24, hasNextPage: false as const }
          }
        }
      })
    )

    const out = value(run.result)

    expect(out.blocking).toBe(false)
    expect(out.findings).toHaveLength(1)
    expect(storedArtifacts[0]?.text).not.toContain('raised before')
    expect(decodeArtifactData(storedArtifacts[0]?.data).findings[0]?.earlier).toBeUndefined()
  })

  it('computes blocking identically with and without an earlier match', async () => {
    const runWithMatch = async (withMatch: boolean) => {
      const baseOutputs = panel({
        code: {
          summary: 'One blocker.',
          findings: [finding('blocker', 'src/c.ts', 7, 'Security issue')]
        }
      })

      const outputs = withMatch
        ? {
            ...baseOutputs,
            'judged/earlier-findings': {
              'src/c.ts:7': { findingRef: 'art-1:src/c.ts:7', verdict: 'duplicate_of' }
            }
          }
        : baseOutputs

      const result = await Effect.runPromise(
        testLoop(review, {
          input: range,
          context: repoContext('repo-a', 'root-cur'),
          outputs,
          hostSteps: {
            'judged/similar-finding-1': {
              items: withMatch
                ? [
                    {
                      kind: 'review_finding' as const,
                      id: 'art-1:src/c.ts:7',
                      title: 'Old security issue',
                      owner: { kind: 'workspace' as const },
                      link: '/runs/old',
                      matchedBy: 'lexical' as const,
                      rank: 1
                    }
                  ]
                : [],
              mode: 'lexical_only' as const,
              lexicalReason: 'no_embedder' as const,
              pageInfo: { limit: 24, hasNextPage: false as const }
            },
            'judged/finding-fates': {
              fates: [{ ref: 'art-1:src/c.ts:7', fate: 'dismissed' as const }]
            }
          }
        })
      )

      return value(result.result)
    }

    const withoutMatch = await runWithMatch(false)
    const withMatch = await runWithMatch(true)

    expect(withMatch.blocking).toBe(withoutMatch.blocking)
    expect(withMatch.blocking).toBe(true)
  })

  it('persists accepted rebuttals in data.withdrawn without listing a fresh finding sharing that id and leaves Run output verdicts unchanged', async () => {
    const storedArtifacts: { readonly data?: Schema.Json | undefined }[] = []

    const prior: MergedFinding = {
      id: 'src/cache.ts:40',
      severity: 'major',
      file: 'src/cache.ts',
      line: 40,
      detail: 'Stale cache entry',
      ...based,
      seats: ['code-review']
    }

    // Case 1: accepted rebuttal, no fresh finding sharing id -> stored in data.withdrawn.
    const acceptedRun = await Effect.runPromise(
      testLoop(review, {
        input: {
          ...range,
          earlier: [prior],
          rebuttals: [{ findingId: prior.id, reason: 'Already invalidated on write' }]
        },
        outputs: panel({
          code: {
            summary: 'Rebuttal accepted.',
            findings: [],
            followUps: [{ id: prior.id, status: 'still_there' }],
            verdicts: [{ findingId: prior.id, accepted: true }]
          }
        }),
        activities: {
          artifact: {
            run: request => {
              storedArtifacts.push({ data: request.data })

              return Effect.succeed({ artifactId: 'art-withdrawn' })
            }
          }
        }
      })
    )

    expect(value(acceptedRun.result).verdicts).toEqual([{ findingId: prior.id, accepted: true }])
    expect(decodeArtifactData(storedArtifacts[0]?.data).withdrawn).toEqual([
      { findingId: prior.id, reason: 'Already invalidated on write' }
    ])

    // Case 2: accepted rebuttal AND fresh worse finding sharing the same id -> fresh id NOT listed in data.withdrawn, verdicts unchanged.
    const sharedArtifacts: { readonly data?: Schema.Json | undefined }[] = []

    const sharedIdRun = await Effect.runPromise(
      testLoop(review, {
        input: {
          ...range,
          earlier: [prior],
          rebuttals: [{ findingId: prior.id, reason: 'Already invalidated on write' }]
        },
        outputs: panel({
          code: {
            summary: 'New blocker on same line.',
            findings: [finding('blocker', 'src/cache.ts', 40, 'Race condition drops tenant isolation')],
            followUps: [{ id: prior.id, status: 'still_there' }],
            verdicts: [{ findingId: prior.id, accepted: true }]
          }
        }),
        activities: {
          artifact: {
            run: request => {
              sharedArtifacts.push({ data: request.data })

              return Effect.succeed({ artifactId: 'art-shared' })
            }
          }
        }
      })
    )

    expect(value(sharedIdRun.result).verdicts).toEqual([{ findingId: prior.id, accepted: false }])
    expect(decodeArtifactData(sharedArtifacts[0]?.data).withdrawn).toBeUndefined()
  })
})
