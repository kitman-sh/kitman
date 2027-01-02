import { describe, expect, it } from 'bun:test'
import {
  defineLoop,
  scriptedFailure,
  scriptedOverrun,
  testLoop,
  type StepTime,
  type ChangeRequestResult,
  type VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import { TestClock } from 'effect/testing'
import { BuildInput } from './build'
import errand, { Blocked, Done, done } from './errand'

const words = { words: 'Rename fetchUser to loadUser' }

const renamed = { status: 'done', summary: 'Renamed it in 4 files', changed: true, title: 'Rename fetchUser' }

const host = () => {
  const opened: { readonly title: string; readonly body: string }[] = []
  const result: ChangeRequestResult = { id: 'cr-1', number: '1', url: 'https://code.example/pull/1' }

  return {
    opened,
    activities: {
      changeRequest: {
        run: (request: (typeof opened)[number]) => Effect.sync(() => void opened.push(request)).pipe(Effect.as(result))
      }
    }
  }
}

const passing: VerifyResult = {
  revision: 'r1',
  tree: 't1',
  passed: true,
  checks: [
    { name: 'test', command: 'bun test', status: 'passed', preExisting: false, durationMs: 900, evidenceId: 'e1' }
  ]
}

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Errand failed: ${String(result.cause)}`)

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
      Effect.andThen(Effect.die(new Error(`Errand test did not settle within ${hours} hours`)))
    )
  }).pipe(Effect.provide(TestClock.layer()))

describe('errand', () => {
  it('runs one agent Step with no review, verifies, and opens a ChangeRequest marked unreviewed by default', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(errand, {
          input: words,
          outputs: { 'done/errand': renamed },
          verifications: { verify: passing },
          answers: { chosen: 'open_cr' },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'opened', changeRequest: { id: 'cr-1' } })
        expect(run.questions[0]?.decision?.options?.map(option => option.id)).toEqual([
          'open_cr',
          'hand_to_build',
          'discard'
        ])
        expect(run.questions[0]?.decision?.blocks).toHaveLength(1)
        expect(run.agentLaunches.map(launch => launch.step)).toEqual(['done/errand'])
        expect(run.agentLaunches[0]?.skill).toBe('implement')
        expect(run.agentLaunches[0]?.prompt).toContain('fetch no ticket')
        expect(run.agentLaunches[0]?.prompt).toContain('Skip its final code-review')
        expect(run.childLaunches).toEqual([])
        expect(run.steps.map(step => step.name)).toEqual([
          'done/errand',
          'verify',
          'chosen',
          'opened/change-request',
          'opened/write-back'
        ])
        expect(opened[0]?.title).toBe('Rename fetchUser')
        expect(opened[0]?.body).toContain('**Unreviewed errand.**')
        expect(opened[0]?.body).toContain('bun test')
      })
    ))

  it('ends done with the Build’s summary when the Build it hands to finds nothing to change', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(errand, {
          input: words,
          outputs: { 'done/errand': renamed },
          verifications: { verify: passing },
          answers: { chosen: 'hand_to_build' },
          children: {
            build: {
              status: 'nothing_to_do',
              summary: 'Already fixed on the branch',
              claims: [],
              criteria: [],
              revision: 'r0',
              tree: 'tree-r0'
            }
          },
          activities: host().activities
        })

        expect(value(run.result)).toEqual({ status: 'done', summary: 'Already fixed on the branch' })
      })
    ))

  it('ends done with the ChangeRequest the Build left open, for a person to close', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const changeRequest = { id: 'cr-9', number: '9', url: 'https://code.example/pull/9' }

        const run = yield* testLoop(errand, {
          input: words,
          outputs: { 'done/errand': renamed },
          verifications: { verify: passing },
          answers: { chosen: 'hand_to_build' },
          children: {
            build: {
              status: 'nothing_to_do',
              summary: 'Already on the target',
              claims: [],
              criteria: [],
              revision: 'r0',
              tree: 'tree-r0',
              changeRequest
            }
          },
          activities: host().activities
        })

        expect(value(run.result)).toEqual({ status: 'done', summary: 'Already on the target', changeRequest })
      })
    ))

  it('hands the change to Build for a full review from where it left off', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(errand, {
          input: words,
          outputs: { 'done/errand': renamed },
          verifications: { verify: passing },
          answers: { chosen: 'hand_to_build' },
          children: {
            build: {
              changeRequest: { id: 'cr-2', number: '2', url: 'https://code.example/pull/2' },
              revision: 'r2',
              tree: 't2',
              settled: true,
              unsettled: [],
              rounds: 1,
              stopped: 'settled',
              criteria: [],
              next: { changeRequestId: 'cr-2' }
            }
          },
          activities
        })

        expect(value(run.result)).toMatchObject({ status: 'handed_to_build', changeRequest: { id: 'cr-2' } })
        expect(run.childLaunches).toMatchObject([
          { step: 'build', loop: 'build', input: { words: words.words, revision: 'r1' } }
        ])
        expect(opened).toEqual([])
      })
    ))

  it('discards the change when told to', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(errand, {
          input: words,
          outputs: { 'done/errand': renamed },
          verifications: { verify: passing },
          answers: { chosen: 'discard' },
          activities
        })

        expect(value(run.result)).toEqual({ status: 'discarded', summary: 'Renamed it in 4 files' })
        expect(opened).toEqual([])
      })
    ))

  it('ends with the summary and no ChangeRequest when nothing changed', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const run = yield* testLoop(errand, {
          input: { words: 'Why does the login test flake?' },
          outputs: { 'done/errand': { status: 'done', summary: 'It races the session cookie', changed: false } },
          activities
        })

        expect(value(run.result)).toEqual({ status: 'done', summary: 'It races the session cookie' })
        expect(run.steps.map(step => step.name)).toEqual(['done/errand'])
        expect(opened).toEqual([])
      })
    ))

  it('ends an errand that is really a feature by offering Build with the same words', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(errand, {
          input: { words: 'Add SSO' },
          outputs: {
            'done/errand': { status: 'too_big', summary: 'SSO needs a provider and three screens', changed: false }
          }
        })

        expect(value(run.result)).toEqual({ status: 'too_big', summary: 'SSO needs a provider and three screens' })
        expect(run.steps.map(step => step.name)).toEqual(['done/errand'])
        expect(errand.offers).toEqual([{ id: 'build', title: 'Build it with a full review', loop: 'build' }])
        // A taken offer carries the Input fields the offered Loop declares, so Build gets the same words.
        expect(BuildInput.fields).toHaveProperty('words')
      })
    ))

  it('ends an errand that runs past its hour as too big, offering Build', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(errand, {
          input: { words: 'Add SSO' },
          outputs: { 'done/errand': scriptedFailure('The Step ran past its time budget') }
        })

        expect(value(run.result)).toEqual({
          status: 'too_big',
          summary: "It took longer than an errand's 1 hour, so it is a feature: Build can do it with a full review."
        })
      })
    ))

  it.each<[StepTime, { status: 'blocked' | 'too_big'; summary: string }]>([
    [
      { workedMillis: 3 * 60_000, waitedMillis: 57 * 60_000 },
      {
        status: 'blocked',
        summary: "It ran out of an errand's 1 hour after 3 minutes of work and 57 minutes waiting on a person."
      }
    ],
    [
      { workedMillis: 9 * 60_000, waitedMillis: 60_000, otherWaitMillis: 50 * 60_000 },
      {
        status: 'blocked',
        summary:
          "It ran out of an errand's 1 hour after 9 minutes of work, 1 minute waiting on a person and 50 minutes waiting on other answers."
      }
    ],
    [
      { workedMillis: 10 * 60_000, waitedMillis: 0, otherWaitMillis: 50 * 60_000 },
      {
        status: 'blocked',
        summary: "It ran out of an errand's 1 hour after 10 minutes of work and 50 minutes waiting on other answers."
      }
    ],
    [
      { workedMillis: 60 * 60_000, waitedMillis: 8 * 3_600_000 },
      {
        status: 'too_big',
        summary:
          "It took longer than an errand's 1 hour, with 1 hour of work and 8 hours waiting on a person, so it is a feature: Build can do it with a full review."
      }
    ]
  ])('calls an errand past its hour too big only when its agent worked most of it: %o', (time, ended) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(errand, {
          input: { words: 'Add SSO' },
          outputs: { 'done/errand': scriptedOverrun(time) }
        })

        expect(value(run.result)).toEqual(ended)
      })
    )
  )

  it("runs a fork's Layer in place of its `done` Step, and the rest of its Steps as they are", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { opened, activities } = host()

        const forked = defineLoop({
          ...errand,
          provide: done.layer(request =>
            Effect.succeed(
              new Done({ summary: `Ran the codemod for: ${request.words}`, changed: true, title: 'Run the codemod' })
            )
          )
        })

        const run = yield* timed(testLoop(forked, { input: words, verifications: { verify: passing }, activities }))

        expect(value(run.result)).toMatchObject({
          status: 'opened',
          summary: 'Ran the codemod for: Rename fetchUser to loadUser',
          changeRequest: { id: 'cr-1' }
        })
        expect(run.agentLaunches).toEqual([])
        expect(run.steps.map(step => step.name)).toEqual([
          'verify',
          'chosen',
          'opened/change-request',
          'opened/write-back'
        ])
        expect(opened[0]?.title).toBe('Run the codemod')
      })
    ))

  it('starts nothing for its Task until the base has what another plan delivered of its blocker', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const blocker = { key: 'KIT-7', integration: 'kitman/OTHER-1/integration' }

        const read = (state: 'landed' | 'missing') => ({
          status: 'read',
          repoBindingId: 'repo-a',
          base: { branch: 'main', revision: 'main-1' },
          blockers: [{ ...blocker, state }],
          readAt: '2026-12-28T10:00:00.000Z'
        })

        const run = yield* testLoop(errand, {
          context: { continuing: undefined },
          input: { ...words, taskId: 'task-1' },
          outputs: { 'done/errand': { status: 'done', summary: 'Nothing to change', changed: false } },
          hostSteps: {
            'blockersAwaited/baseLooked/read': read('missing'),
            'blockersAwaited/baseLooked#2/read': read('landed')
          }
        })

        const names = run.steps.map(step => step.name)

        expect(run.waits).toHaveLength(1)
        expect(names.indexOf('blockersAwaited/baseLooked#2/held')).toBe(names.indexOf('done/errand') - 1)
      })
    ))

  it('ends blocked with what stopped the agent', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(errand, {
          input: words,
          outputs: { 'done/errand': { status: 'blocked', summary: 'The registry is down', changed: false } }
        })

        expect(value(run.result)).toEqual({ status: 'blocked', summary: 'The registry is down' })
        expect(run.steps.map(step => step.name)).toEqual(['done/errand'])
      })
    ))

  it('ends blocked, with no check and no Question, when `done` says so', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(errand, {
          input: words,
          steps: { done: done.succeeded(new Blocked({ summary: 'The registry is down' })) }
        })

        expect(value(run.result)).toEqual({ status: 'blocked', summary: 'The registry is down' })
        expect(run.steps).toEqual([])
      })
    ))
})
