import { describe, expect, it } from 'bun:test'
import { defineLoop, scriptedFailure, testLoop, type AlertTaskRequest, type AlertTaskResult } from '@kitman-sh/sdk/loop'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import { TestClock } from 'effect/testing'
import firewatch, { investigated } from './firewatch'

const alert = { fingerprint: 'fp-checkout-5xx', title: 'Checkout error rate above 5%', service: 'checkout' }

const concluded = (fix?: string, confidence: 'high' | 'medium' | 'low' = 'high') => ({
  summary: 'Refunds round to the wrong cent since the last release',
  cause: 'Refund totals use floating point',
  confidence,
  sources: ['logs: checkout 12:04 RangeError', 'src/refunds.ts:41'],
  telemetry: [
    { source: 'Loki', reached: true },
    { source: 'Grafana', reached: false, tried: 'No token on the Runner' }
  ],
  inCode: fix !== undefined,
  ...(fix === undefined ? undefined : { fix })
})

/** Answers each alertTask Step in turn and records what it was asked and stored. */
const host = (
  placed: readonly AlertTaskResult[] = [
    { taskId: 'task-9', created: true },
    { taskId: 'task-9', created: false }
  ]
) => {
  const stored: { readonly kind: string; readonly title: string; readonly text: string }[] = []
  const asked: (typeof AlertTaskRequest.Type)[] = []
  let read = 0

  return {
    stored,
    asked,
    activities: {
      artifact: {
        run: (request: (typeof stored)[number]) =>
          Effect.sync(() => {
            stored.push(request)

            return { artifactId: `artifact-${stored.length}` }
          })
      },
      alertTask: {
        run: (request: (typeof asked)[number]) =>
          Effect.sync(() => {
            asked.push(request)

            return placed[Math.min(read++, placed.length - 1)] ?? { created: false }
          })
      }
    }
  }
}

const builtFix = {
  changeRequest: { id: 'cr-1', number: '1', url: 'https://code.example/acme/app/pull/1' },
  revision: 'r2',
  tree: 't2',
  settled: true,
  unsettled: [],
  rounds: 1,
  stopped: 'settled',
  criteria: [],
  next: { changeRequestId: 'cr-1' }
}

const value = <A>(result: Exit.Exit<A, unknown>) => {
  if (!Exit.isSuccess(result)) throw new Error(`Firewatch failed: ${String(result.cause)}`)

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
      Effect.andThen(Effect.die(new Error(`Firewatch test did not settle within ${hours} hours`)))
    )
  }).pipe(Effect.provide(TestClock.layer()))

describe('firewatch', () => {
  it('starts on a monitoring alert and binds the alert as its Input', () => {
    expect(firewatch.when).toEqual([{ event: 'monitoring.alert', input: { alert: 'alert' } }])
    expect(firewatch.outcome).toBe('investigation')
    expect(firewatch.version).toBe('2.2.0')
  })

  it('records the conclusion on the alert’s Bug Task, stating what telemetry it could not reach', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, asked, activities } = host()

        const run = yield* testLoop(firewatch, {
          input: { alert },
          outputs: { 'investigated/investigate': concluded() },
          activities
        })

        expect(value(run.result)).toEqual({
          status: 'concluded',
          taskId: 'task-9',
          conclusionArtifactId: 'artifact-1',
          resolvedDuring: false,
          fix: 'none'
        })
        expect(asked[0]).toEqual({
          fingerprint: 'fp-checkout-5xx',
          title: alert.title,
          windowHours: 6,
          priority: 'high'
        })
        expect(run.steps.map(step => step.name)).toEqual([
          'folded/task',
          'investigated/investigate',
          'concluded/task',
          'concluded/conclusion',
          'concluded/summary'
        ])
        expect(stored[0]?.text).toContain('Out of reach:\n- Grafana: No token on the Runner')
      })
    ))

  it('folds a repeat into the open Run instead of investigating again', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host([
          { taskId: 'task-9', created: false, joined: { kind: 'run', runId: 'run-1' } }
        ])

        const run = yield* testLoop(firewatch, { input: { alert }, activities })

        expect(value(run.result)).toEqual({
          status: 'folded',
          taskId: 'task-9',
          joinedRunId: 'run-1',
          resolvedDuring: false,
          fix: 'none'
        })
        expect(run.agentLaunches).toEqual([])
        expect(stored).toEqual([])
      })
    ))

  it('says in the report that the alert resolved on its own during the investigation', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host([
          { taskId: 'task-9', created: true },
          { taskId: 'task-9', created: false, resolved: true }
        ])

        const run = yield* timed(
          testLoop(firewatch, {
            input: { alert, autoFix: true },
            outputs: { 'investigated/investigate': concluded('Use integer cents') },
            activities
          })
        )

        // Resolved on its own, even a confident fix is not started unasked.
        expect(value(run.result)).toMatchObject({ resolvedDuring: true, fix: 'declined' })
        expect(stored[0]?.text).toContain('It resolved on its own while it was being investigated.')
      })
    ))

  it('ends a resolve with nothing to investigate', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { asked, activities } = host([{ created: false }])

        const run = yield* testLoop(firewatch, { input: { alert: { ...alert, status: 'resolved' } }, activities })

        expect(value(run.result)).toEqual({ status: 'resolved', resolvedDuring: false, fix: 'none' })
        expect(asked[0]?.resolved).toBe(true)
        expect(run.agentLaunches).toEqual([])
      })
    ))

  it('asks to start a fix with a default of Not now, leaving the fix as an offer on the Run', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* timed(
          testLoop(firewatch, {
            input: { alert },
            outputs: { 'investigated/investigate': concluded('Use integer cents for refunds') },
            activities: host().activities
          })
        )

        expect(value(run.result)).toMatchObject({
          fix: 'declined',
          fixRequest: { words: expect.stringContaining('Use integer cents for refunds'), outcome: 'bug' }
        })
        expect(run.childLaunches).toEqual([])
        expect(firewatch.offers).toEqual([
          { id: 'build-fix', title: 'Build the fix', loop: 'build', from: 'fixRequest' }
        ])
      })
    ))

  it('starts a bug Build unasked only when the Team opted in and the conclusion is confident', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* timed(
          testLoop(firewatch, {
            input: { alert, autoFix: true },
            outputs: { 'investigated/investigate': concluded('Use integer cents for refunds') },
            children: { 'fixOffered/fix': builtFix },
            activities: host().activities
          })
        )

        expect(value(started.result)).toMatchObject({
          fix: 'started',
          changeRequestUrl: 'https://code.example/acme/app/pull/1'
        })
        expect(started.childLaunches).toMatchObject([
          { step: 'fixOffered/fix', loop: 'build', input: { outcome: 'bug', taskId: 'task-9' } }
        ])

        const unsure = yield* timed(
          testLoop(firewatch, {
            input: { alert, autoFix: true },
            outputs: { 'investigated/investigate': concluded('Use integer cents for refunds', 'medium') },
            activities: host().activities
          })
        )

        expect(value(unsure.result)).toMatchObject({ fix: 'declined' })
      })
    ))

  it('starts a fix when someone answers Start a fix', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(firewatch, {
          input: { alert, repoBindingId: 'repo-1' },
          outputs: { 'investigated/investigate': concluded('Use integer cents for refunds') },
          answers: { 'fixOffered/start-fix': 'start_fix' },
          children: { 'fixOffered/fix': builtFix },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({ fix: 'started' })
        expect(run.questions[0]?.decision?.options?.map(option => option.id)).toEqual(['start_fix', 'not_now'])
        expect(run.questions[0]?.decision?.blocks).toHaveLength(1)
        expect(run.childLaunches[0]?.input).toMatchObject({ repoBindingId: 'repo-1', outcome: 'bug' })
      })
    ))

  it('declines a fix when someone answers not_now', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(firewatch, {
          input: { alert },
          outputs: { 'investigated/investigate': concluded('Use integer cents for refunds') },
          answers: { 'fixOffered/start-fix': 'not_now' },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({ fix: 'declined' })
        expect(run.childLaunches).toEqual([])
      })
    ))

  it('ends its fix as unneeded, with no ChangeRequest, when the Build finds nothing to change', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(firewatch, {
          input: { alert },
          outputs: { 'investigated/investigate': concluded('Use integer cents for refunds') },
          answers: { 'fixOffered/start-fix': 'start_fix' },
          children: {
            'fixOffered/fix': {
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

        expect(value(run.result)).toMatchObject({ fix: 'unneeded' })
        expect(value(run.result)).not.toHaveProperty('changeRequestUrl')
      })
    ))

  it('names the ChangeRequest an unneeded fix left open, for a person to close', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(firewatch, {
          input: { alert },
          outputs: { 'investigated/investigate': concluded('Use integer cents for refunds') },
          answers: { 'fixOffered/start-fix': 'start_fix' },
          children: {
            'fixOffered/fix': {
              status: 'nothing_to_do',
              summary: 'Already on the target',
              claims: [],
              criteria: [],
              revision: 'r0',
              tree: 'tree-r0',
              changeRequest: { id: 'cr-9', number: '9', url: 'https://code.example/pull/9' }
            }
          },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({ fix: 'unneeded', changeRequestUrl: 'https://code.example/pull/9' })
      })
    ))

  it("runs a fork's Layer in place of its `investigated` Step, and the rest of its Steps as they are", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { stored, activities } = host()

        const forked = defineLoop({
          ...firewatch,
          provide: investigated.layer(({ alert: fired }) =>
            Effect.succeed({
              ...concluded(),
              summary: `Runbook says ${JSON.stringify(fired['service'])} restarts`,
              sources: ['runbooks/checkout.md'] as const
            })
          )
        })

        const run = yield* testLoop(forked, { input: { alert }, activities })

        expect(value(run.result)).toEqual({
          status: 'concluded',
          taskId: 'task-9',
          conclusionArtifactId: 'artifact-1',
          resolvedDuring: false,
          fix: 'none'
        })
        expect(run.agentLaunches).toEqual([])
        expect(run.steps.map(step => step.name)).toEqual([
          'folded/task',
          'concluded/task',
          'concluded/conclusion',
          'concluded/summary'
        ])
        expect(stored[0]?.text).toContain('Runbook says "checkout" restarts')
      })
    ))

  it('ends with the fix failed and still on offer when the Build it started fails', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const run = yield* testLoop(firewatch, {
          input: { alert },
          outputs: { 'investigated/investigate': concluded('Use integer cents for refunds') },
          answers: { 'fixOffered/start-fix': 'start_fix' },
          children: { 'fixOffered/fix': scriptedFailure('The Build failed') },
          activities: host().activities
        })

        expect(value(run.result)).toMatchObject({ status: 'concluded', fix: 'failed', fixRequest: { outcome: 'bug' } })
      })
    ))

  it.each([
    ['critical', 'urgent'],
    ['warning', 'medium'],
    ['info', 'low'],
    ['whatever', 'high']
  ] as const)('gives a %s alert’s Task priority %s', (severity, priority) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { asked, activities } = host([{ taskId: 'task-9', created: false, joined: { kind: 'run', runId: 'r' } }])

        yield* testLoop(firewatch, { input: { alert: { ...alert, severity } }, activities })
        expect(asked[0]?.priority).toBe(priority)
      })
    )
  )
})
