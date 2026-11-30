import { describe, expect, it } from '@effect/vitest'
import { journalEntryBytes, journalEntryMaxBytes } from '@kitman/core/run-journal'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as Tracer from 'effect/Tracer'
import { Activity, DurableClock } from 'effect/workflow'
import {
  agent,
  approveChangeRequest,
  checkLoop,
  defineKit,
  defineLoop,
  reportPipeline,
  scriptedFailure,
  step,
  StepDefinedTwice,
  stepName,
  testLoop,
  verify,
  waitFor,
  WaitTimedOut,
  type LoopServices
} from './index'
import { definedSteps, stepDefinedTwice, stepManifests } from './internal'

const implementer = agent('implementer')

class Green extends Schema.TaggedClass<Green>()('Green', { head: Schema.String }) {}

class Skipped extends Schema.TaggedClass<Skipped>()('Skipped', {}) {}

const isGreen = Schema.is(Green)

class PipelineFailed extends Schema.TaggedError<PipelineFailed>()('PipelineFailed', { head: Schema.String }) {}

const pipelineEvent = (status: string, head = 'abc') => ({
  type: 'change_request.pipeline',
  payload: { status, head }
})

const green = step('green', {
  payload: { changeRequest: Schema.String.annotate({ description: 'The ChangeRequest whose pipeline is waited for' }) },
  success: Schema.Union([Green, Skipped]),
  error: PipelineFailed,
  run: Effect.fn(function* ({ changeRequest }) {
    const event = yield* waitFor('pipeline', {
      event: 'change_request.pipeline',
      filter: { changeRequestId: changeRequest },
      timeout: '1 hour'
    })

    const head = Predicate.isString(event.payload.head) ? event.payload.head : ''

    if (event.payload.status !== 'success') return yield* new PipelineFailed({ head })

    return new Green({ head })
  })
})

const Output = Schema.Struct({ status: Schema.String, head: Schema.String })

const loopOf = <E>(run: () => Effect.Effect<typeof Output.Type, E, LoopServices>) =>
  defineLoop({
    id: 'land',
    title: 'Land',
    input: Schema.Struct({}),
    output: Output,
    agents: { implementer: 'implementer' },
    checkout: 'none',
    capabilities: ['agent_work'],
    run
  })

const land = loopOf(() =>
  Effect.gen(function* () {
    const result = yield* green({ changeRequest: 'cr-1' })

    return isGreen(result) ? { status: 'green', head: result.head } : { status: 'skipped', head: '' }
  }).pipe(Effect.catchTag('PipelineFailed', failed => Effect.succeed({ status: 'red', head: failed.head })))
)

/** Waits for one pipeline in each of two defined Steps that both name their wait `pipeline`. */
const level = step('level', {
  payload: { changeRequest: Schema.String },
  success: Schema.String,
  run: ({ changeRequest }) =>
    Effect.map(
      waitFor('pipeline', {
        event: 'change_request.pipeline',
        filter: { changeRequestId: changeRequest },
        timeout: '1 hour'
      }),
      event => (Predicate.isString(event.payload.head) ? event.payload.head : '')
    )
})

/** A defined Step built of another defined Step. */
const landed = step('landed', {
  payload: { changeRequest: Schema.String },
  success: Green,
  error: PipelineFailed,
  run: ({ changeRequest }) =>
    Effect.map(green({ changeRequest }), result => (isGreen(result) ? result : new Green({ head: 'none' })))
})

const exitValue = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause))

describe('step', () => {
  it.effect('runs its Steps under its name and gives its typed result', () =>
    Effect.gen(function* () {
      const result = yield* testLoop(land, { input: {}, events: { 'green/pipeline': pipelineEvent('success') } })

      expect(exitValue(result.result)).toEqual({ status: 'green', head: 'abc' })
      expect(result.steps.map(taken => taken.name)).toEqual(['green/pipeline'])
      expect(result.waits.map(wait => wait.step)).toEqual(['green/pipeline'])
    })
  )

  it.effect("puts a tagged error in the caller's error channel, where catchTag handles it", () =>
    Effect.gen(function* () {
      const result = yield* testLoop(land, { input: {}, events: { 'green/pipeline': pipelineEvent('failed', 'def') } })

      expect(exitValue(result.result)).toEqual({ status: 'red', head: 'def' })
    })
  )

  it.effect('fails the Run with an error no caller handles', () =>
    Effect.gen(function* () {
      const unhandled = loopOf(() => Effect.map(green({ changeRequest: 'cr-1' }), () => ({ status: 'done', head: '' })))

      const result = yield* testLoop(unhandled, {
        input: {},
        events: { 'green/pipeline': pipelineEvent('failed', 'def') }
      })

      expect(exitValue(result.result)).toEqual(new PipelineFailed({ head: 'def' }))
    })
  )

  it.effect('runs the replacement a Loop provides wherever the Step is called, inside other defined Steps too', () =>
    Effect.gen(function* () {
      const both = loopOf(() =>
        Effect.gen(function* () {
          const direct = yield* green({ changeRequest: 'cr-1' })
          const nested = yield* landed({ changeRequest: 'cr-1' })

          return { status: direct._tag, head: nested.head }
        })
      )

      const forked = defineLoop({
        ...both,
        provide: green.layer(({ changeRequest }) => Effect.succeed(new Green({ head: `qa-${changeRequest}` })))
      })

      const result = yield* testLoop(forked, { input: {} })

      expect(exitValue(result.result)).toEqual({ status: 'Green', head: 'qa-cr-1' })
      expect(result.steps).toEqual([])
      expect(result.visits.map(visit => visit.name)).toEqual(['green', 'landed/green', 'landed'])

      const original = yield* testLoop(both, {
        input: {},
        events: { 'green/pipeline': pipelineEvent('success'), 'landed/green/pipeline': pipelineEvent('success') }
      })

      expect(exitValue(original.result)).toEqual({ status: 'Green', head: 'abc' })
    })
  )

  it('refuses a replacement with another payload, result or error', () => {
    // @ts-expect-error: the payload has no `branch`.
    green.layer(({ branch }: { readonly branch: string }) => Effect.succeed(new Green({ head: branch })))
    // @ts-expect-error: `Skipped` and `Green` are the only results.
    green.layer(() => Effect.succeed({ head: 'abc' }))
    // @ts-expect-error: `PipelineFailed` is the only error of its own.
    green.layer(() => Effect.fail(new Skipped()))

    expect(green.layer(() => Effect.succeed(new Skipped()))).toBeDefined()
  })

  it.effect('names a Step under each defined Step and each visit, so one name is never a DuplicateStep', () =>
    Effect.gen(function* () {
      const twice = loopOf(() =>
        Effect.gen(function* () {
          yield* level({ changeRequest: 'cr-1' })
          yield* green({ changeRequest: 'cr-1' })
          const again = yield* green({ changeRequest: 'cr-1' })

          return { status: 'done', head: isGreen(again) ? again.head : '' }
        })
      )

      const result = yield* testLoop(twice, {
        input: {},
        events: {
          'level/pipeline': pipelineEvent('success', 'one'),
          'green/pipeline': pipelineEvent('success', 'two'),
          'green#2/pipeline': pipelineEvent('success', 'three')
        }
      })

      expect(exitValue(result.result)).toEqual({ status: 'done', head: 'three' })
      expect(result.steps.map(taken => taken.name)).toEqual(['level/pipeline', 'green/pipeline', 'green#2/pipeline'])
    })
  )

  it.effect('reports the verification of its own visit, so a Step name it refers to is scoped as its Steps are', () =>
    Effect.gen(function* () {
      const reported = step('reported', {
        payload: {},
        run: () =>
          Effect.andThen(
            verify('checks', {}),
            reportPipeline('report', { changeRequestId: 'cr-1', verification: 'checks' })
          ).pipe(Effect.asVoid)
      })

      const loop = defineLoop({
        id: 'reporter',
        title: 'Reporter',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        agents: {},
        checkout: 'none',
        capabilities: ['verify'],
        run: () => Effect.as(Effect.andThen(reported({}), reported({})), {})
      })

      const verifications: string[] = []

      const result = yield* testLoop(loop, {
        input: {},
        activities: {
          mergeChangeRequest: {
            report: request =>
              Effect.sync(() => verifications.push(request.verification)).pipe(
                Effect.as({ head: 'head', status: 'success' as const })
              )
          }
        }
      })

      expect(Exit.isSuccess(result.result)).toBe(true)
      expect(verifications).toEqual(['reported/checks', 'reported#2/checks'])
    })
  )

  it.effect('reports a verification taken outside the visit, by the nearest visit that took it', () =>
    Effect.gen(function* () {
      const reported = step('reported', {
        payload: {},
        run: () => reportPipeline('report', { changeRequestId: 'cr-1', verification: 'checks' }).pipe(Effect.asVoid)
      })

      const landed = step('landed', {
        payload: {},
        run: () => Effect.andThen(verify('checks', {}), reported({}))
      })

      const loop = defineLoop({
        id: 'reporter',
        title: 'Reporter',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        agents: {},
        checkout: 'none',
        capabilities: ['verify'],
        run: () =>
          Effect.gen(function* () {
            yield* verify('checks', {})
            yield* reported({})
            yield* landed({})

            return {}
          })
      })

      const verifications: string[] = []

      const result = yield* testLoop(loop, {
        input: {},
        activities: {
          mergeChangeRequest: {
            report: request =>
              Effect.sync(() => verifications.push(request.verification)).pipe(
                Effect.as({ head: 'head', status: 'success' as const })
              )
          }
        }
      })

      expect(Exit.isSuccess(result.result)).toBe(true)
      expect(verifications).toEqual(['checks', 'landed/checks'])
    })
  )

  it.effect('approves with the review and sync of its own visit', () =>
    Effect.gen(function* () {
      const approved = step('approved', {
        payload: {},
        run: () =>
          Effect.gen(function* () {
            yield* implementer('review', { prompt: 'Review', output: Schema.String })
            yield* implementer('sync', { prompt: 'Sync', output: Schema.String })
            yield* approveChangeRequest('approve', {
              changeRequestId: 'cr-1',
              head: 'head',
              summary: 'Reviewed',
              review: 'review',
              carries: 'sync'
            })
          })
      })

      const loop = defineLoop({
        id: 'approver',
        title: 'Approver',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        agents: { implementer: 'implementer' },
        checkout: 'none',
        capabilities: ['agent_work', 'approve_change_request'],
        run: () => Effect.as(Effect.andThen(approved({}), approved({})), {})
      })

      const approvals: (string | undefined)[][] = []

      const result = yield* testLoop(loop, {
        input: {},
        outputs: {
          'approved/review': 'ok',
          'approved/sync': 'ok',
          'approved#2/review': 'ok',
          'approved#2/sync': 'ok'
        },
        activities: {
          mergeChangeRequest: {
            approve: request =>
              Effect.sync(() => approvals.push([request.review, request.carries])).pipe(
                Effect.as({ approved: true as const, reviewId: 'review-1' })
              )
          }
        }
      })

      expect(Exit.isSuccess(result.result)).toBe(true)
      expect(approvals).toEqual([
        ['approved/review', 'approved/sync'],
        ['approved#2/review', 'approved#2/sync']
      ])
    })
  )

  it.effect('gives the name of a Step its visit took, which a Step asked for outside the visit refers to', () =>
    Effect.gen(function* () {
      const reviewed = step('reviewed', {
        payload: {},
        success: Schema.String,
        run: () =>
          Effect.andThen(implementer('review', { prompt: 'Review', output: Schema.String }), stepName('review'))
      })

      const loop = defineLoop({
        id: 'approver',
        title: 'Approver',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        agents: { implementer: 'implementer' },
        checkout: 'none',
        capabilities: ['agent_work', 'approve_change_request'],
        run: () =>
          Effect.gen(function* () {
            yield* reviewed({})
            const review = yield* reviewed({})

            yield* approveChangeRequest('approve', {
              changeRequestId: 'cr-1',
              head: 'head',
              summary: 'Reviewed',
              review
            })

            return {}
          })
      })

      const approvals: (string | undefined)[] = []

      const result = yield* testLoop(loop, {
        input: {},
        outputs: { 'reviewed/review': 'ok', 'reviewed#2/review': 'ok' },
        activities: {
          mergeChangeRequest: {
            approve: request =>
              Effect.sync(() => approvals.push(request.review)).pipe(
                Effect.as({ approved: true as const, reviewId: 'review-1' })
              )
          }
        }
      })

      expect(Exit.isSuccess(result.result)).toBe(true)
      expect(approvals).toEqual(['reviewed#2/review'])
    })
  )

  it.live('names a durable clock an author sleeps on inside a visit under that visit', () =>
    Effect.gen(function* () {
      const napped = step('napped', {
        payload: {},
        run: () => DurableClock.sleep({ name: 'nap', duration: '1 millis', inMemoryThreshold: '0 millis' })
      })

      const result = yield* testLoop(
        loopOf(() => Effect.as(Effect.andThen(napped({}), napped({})), { status: 'done', head: '' })),
        { input: {} }
      )

      expect(exitValue(result.result)).toEqual({ status: 'done', head: '' })
      expect(Object.keys(result.journal.deferreds)).toEqual(
        expect.arrayContaining(['DurableClock/napped/nap', 'DurableClock/napped#2/nap'])
      )
    })
  )

  it.effect('names an Activity an author makes inside a visit under that visit', () =>
    Effect.gen(function* () {
      let made = 0

      const counted = step('counted', {
        payload: {},
        success: Schema.Finite,
        run: () => Activity.make({ name: 'count', success: Schema.Finite, execute: Effect.sync(() => ++made) })
      })

      const loop = loopOf(() =>
        Effect.gen(function* () {
          const first = yield* counted({})
          const second = yield* counted({})

          return { status: `${first},${second}`, head: '' }
        })
      )

      const result = yield* testLoop(loop, { input: {} })

      expect(exitValue(result.result)).toEqual({ status: '1,2', head: '' })
      expect(Object.keys(result.journal.activities)).toEqual(
        expect.arrayContaining(['counted/count/1', 'counted#2/count/1', 'step/counted/1', 'step/counted#2/1'])
      )
    })
  )

  it.effect('tells calls side by side apart by key', () =>
    Effect.gen(function* () {
      const seat = step('seat', {
        payload: { seat: Schema.String },
        success: Schema.String,
        key: ({ seat }) => seat,
        run: ({ seat }) => implementer('review', { prompt: `Review as ${seat}`, output: Schema.String })
      })

      const rally = loopOf(() =>
        Effect.map(
          Effect.forEach(['security', 'tests'], name => seat({ seat: name }), { concurrency: 'unbounded' }),
          verdicts => ({ status: verdicts.join(','), head: '' })
        )
      )

      const result = yield* testLoop(rally, {
        input: {},
        outputs: { 'seat[security]/review': 'safe', 'seat[tests]/review': 'covered' }
      })

      expect(exitValue(result.result)).toEqual({ status: 'safe,covered', head: '' })
      expect(result.visits.map(visit => visit.name).toSorted()).toEqual(['seat[security]', 'seat[tests]'])
    })
  )

  it.effect('journals each visit with its payload and outcome', () =>
    Effect.gen(function* () {
      const result = yield* testLoop(land, { input: {}, events: { 'green/pipeline': pipelineEvent('failed', 'def') } })

      expect(result.visits).toEqual([
        {
          name: 'green',
          step: 'green',
          payload: { changeRequest: 'cr-1' },
          outcome: 'PipelineFailed',
          status: 'failed',
          ...green.failed(new PipelineFailed({ head: 'def' }))
        }
      ])
      expect(result.journal.activities['step/green/1']).toMatchObject({
        value: { payload: { changeRequest: 'cr-1' }, outcome: 'PipelineFailed' }
      })
    })
  )

  it.effect('journals a visit too large for an entry within the cap, and ends as it did', () =>
    Effect.gen(function* () {
      const tooLong = 'x'.repeat(journalEntryMaxBytes)

      const echo = step('echo', {
        payload: { said: Schema.String },
        success: Schema.String,
        run: ({ said }) => Effect.succeed(said)
      })

      const refuse = step('refuse', {
        payload: {},
        success: Schema.String,
        error: PipelineFailed,
        run: () => new PipelineFailed({ head: tooLong })
      })

      const loop = loopOf(() =>
        Effect.gen(function* () {
          const small = yield* echo({ said: 'a' })
          const large = yield* echo({ said: tooLong })

          const refused = yield* refuse({}).pipe(Effect.catchTag('PipelineFailed', ({ head }) => Effect.succeed(head)))

          return { status: `${small.length},${large.length},${refused.length}`, head: '' }
        })
      )

      const result = yield* testLoop(loop, { input: {} })

      expect(exitValue(result.result)).toEqual({ status: `1,${tooLong.length},${tooLong.length}`, head: '' })
      expect(result.journal.activities['step/echo/1']).toMatchObject({
        value: { payload: { said: 'a' }, outcome: 'succeeded', result: 'a' }
      })
      expect(journalEntryBytes(result.journal.activities['step/echo#2/1'] ?? null)).toBeLessThanOrEqual(
        journalEntryMaxBytes
      )
      expect(journalEntryBytes(result.journal.activities['step/refuse/1'] ?? null)).toBeLessThanOrEqual(
        journalEntryMaxBytes
      )
      expect(result.visits.map(visit => visit.payload)).toEqual([{ said: 'a' }, { said: tooLong }, {}])
    })
  )

  it.effect('resumes a Run inside a defined Step without running a finished Step again', () =>
    Effect.gen(function* () {
      const twoSteps = step('two-steps', {
        payload: {},
        success: Schema.String,
        run: () =>
          Effect.gen(function* () {
            const first = yield* implementer('first', { prompt: 'One', output: Schema.String })
            const second = yield* implementer('second', { prompt: 'Two', output: Schema.String })

            return `${first}${second}`
          })
      })

      const loop = loopOf(() => Effect.map(twoSteps({}), joined => ({ status: joined, head: '' })))
      const script = { input: {}, outputs: { 'two-steps/first': 'a', 'two-steps/second': 'b' } }
      const first = yield* testLoop(loop, script)

      // As the Run stood while its second Step was going: the visit and that Step had not ended.
      const { 'agent_work/two-steps/second': _second, ...deferreds } = first.journal.deferreds

      const {
        'step/two-steps/1': _visit,
        'agent_work/two-steps/second/1': _launch,
        ...activities
      } = first.journal.activities

      const resumed = yield* testLoop(loop, { ...script, journal: { activities, deferreds } })

      expect(exitValue(resumed.result)).toEqual({ status: 'ab', head: '' })
      expect(resumed.agentLaunches.map(launch => launch.step)).toEqual(['two-steps/second'])
      expect(resumed.activities).toEqual(['agent_work/two-steps/second', 'step/two-steps'])
    })
  )

  it.effect('journals the outcome a retried visit takes, once the retry drops the visit it journaled before', () =>
    Effect.gen(function* () {
      const drafted = step('drafted', {
        payload: {},
        success: Schema.String,
        run: () => implementer('draft', { prompt: 'Draft', output: Schema.String })
      })

      const loop = loopOf(() => Effect.map(drafted({}), draft => ({ status: draft, head: '' })))
      const failed = yield* testLoop(loop, { input: {}, outputs: { 'drafted/draft': scriptedFailure('flaky') } })

      expect(failed.journal.activities['step/drafted/1']).toMatchObject({ value: { outcome: 'StepFailed' } })

      // As resuming a failed Run does: the failed agent Step launches again, and each visit is journaled again.
      const {
        'step/drafted/1': _visit,
        'agent_work/drafted/draft/1': _launch,
        ...activities
      } = failed.journal.activities

      const { 'agent_work/drafted/draft': _draft, ...deferreds } = failed.journal.deferreds

      const retried = yield* testLoop(loop, {
        input: {},
        outputs: { 'drafted/draft': 'done' },
        journal: { activities, deferreds }
      })

      expect(exitValue(retried.result)).toEqual({ status: 'done', head: '' })
      expect(retried.journal.activities['step/drafted/1']).toMatchObject({ value: { outcome: 'succeeded' } })
    })
  )

  it.effect('passes checkLoop for a Loop that visits one Step three times', () =>
    Effect.gen(function* () {
      const thrice = loopOf(() =>
        Effect.gen(function* () {
          const heads: string[] = []

          for (let round = 0; round < 3; round++) {
            const result = yield* green({ changeRequest: 'cr-1' })

            heads.push(isGreen(result) ? result.head : '')
          }

          return { status: 'done', head: heads.join(',') }
        })
      )

      const events = {
        'green/pipeline': pipelineEvent('success', 'one'),
        'green#2/pipeline': pipelineEvent('success', 'two'),
        'green#3/pipeline': pipelineEvent('success', 'three')
      }

      for (const loop of defineKit({ loops: [thrice] }).loops)
        yield* checkLoop(loop, { name: 'three rounds', script: { input: {}, events } })

      const result = yield* testLoop(thrice, { input: {}, events })

      expect(result.visits.map(visit => [visit.name, visit.outcome])).toEqual([
        ['green', 'Green'],
        ['green#2', 'Green'],
        ['green#3', 'Green']
      ])
    })
  )

  it.effect('makes each visit a span with its Steps under it', () =>
    Effect.gen(function* () {
      const spans: Tracer.NativeSpan[] = []

      const tracer = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)

          spans.push(span)

          return span
        }
      })

      yield* testLoop(land, { input: {}, events: { 'green/pipeline': pipelineEvent('success') } }).pipe(
        Effect.withTracer(tracer)
      )

      const visit = spans.find(span => span.name === 'green')
      const wait = spans.find(span => span.name === 'green/pipeline')

      expect(Object.fromEntries(visit?.attributes ?? [])).toEqual({
        'kitman.loop': 'land',
        'kitman.step': 'green',
        'kitman.visit': 'green',
        'kitman.outcome': 'Green'
      })
      expect(Option.map(wait?.parent ?? Option.none(), parent => parent.spanId)).toEqual(Option.some(visit?.spanId))
    })
  )

  it.effect("scripts a defined Step's outcome by name, running none of its Steps, and reports each visit", () =>
    Effect.gen(function* () {
      const twice = loopOf(() =>
        Effect.gen(function* () {
          const first = yield* green({ changeRequest: 'cr-1' })
          const second = yield* green({ changeRequest: 'cr-2' })

          return { status: `${first._tag},${second._tag}`, head: '' }
        }).pipe(Effect.catchTag('PipelineFailed', failed => Effect.succeed({ status: 'red', head: failed.head })))
      )

      const scripted = yield* testLoop(twice, {
        input: {},
        steps: { green: green.succeeded(new Skipped()) }
      })

      expect(exitValue(scripted.result)).toEqual({ status: 'Skipped,Skipped', head: '' })
      expect(scripted.steps).toEqual([])

      const byVisit = yield* testLoop(twice, {
        input: {},
        steps: {
          green: green.succeeded(new Green({ head: 'abc' })),
          'green#2': green.failed(new PipelineFailed({ head: 'def' }))
        }
      })

      expect(exitValue(byVisit.result)).toEqual({ status: 'red', head: 'def' })
      expect(byVisit.visits.map(visit => [visit.name, visit.outcome, visit.scripted])).toEqual([
        ['green', 'Green', true],
        ['green#2', 'PipelineFailed', true]
      ])
    })
  )
  it.effect('scripts a visit that ends in an error a lent Step fails with, which the Loop handles', () =>
    Effect.gen(function* () {
      const timedOut = loopOf(() =>
        Effect.map(green({ changeRequest: 'cr-1' }), () => ({ status: 'green', head: '' })).pipe(
          Effect.catchTags({
            WaitTimedOut: () => Effect.succeed({ status: 'timed out', head: '' }),
            PipelineFailed: failed => Effect.succeed({ status: 'red', head: failed.head })
          })
        )
      )

      const result = yield* testLoop(timedOut, {
        input: {},
        steps: { green: green.failed(new WaitTimedOut({ step: 'green/pipeline', event: 'change_request.pipeline' })) }
      })

      expect(exitValue(result.result)).toEqual({ status: 'timed out', head: '' })
      expect(result.visits.map(visit => visit.outcome)).toEqual(['WaitTimedOut'])
    })
  )
})

describe("a visit's journal entry", () => {
  const Bulk = Schema.Struct({
    texts: Schema.Array(Schema.String),
    byName: Schema.Record(Schema.String, Schema.String)
  })

  class Carried extends Schema.TaggedClass<Carried>()('Carried', { bulk: Bulk }) {}

  class Dropped extends Schema.TaggedError<Dropped>()('Dropped', { bulk: Bulk }) {}

  const carried = step('carried', {
    payload: { bulk: Bulk, drop: Schema.optionalKey(Schema.Boolean) },
    success: Carried,
    error: Dropped,
    run: ({ bulk, drop }) =>
      drop === true ? Effect.fail(new Dropped({ bulk })) : Effect.succeed(new Carried({ bulk }))
  })

  const total = ({ bulk: { texts, byName } }: Carried) => [...texts, ...Object.values(byName)].join('').length

  const carrying = (bulk: typeof Bulk.Type, drop = false) =>
    loopOf(() =>
      Effect.map(carried(drop ? { bulk, drop } : { bulk }), ended => ({ status: ended._tag, head: `${total(ended)}` }))
    )

  const bulkOf = (texts: readonly string[]) => ({ texts, byName: {} })

  const entryOf = (journal: { readonly activities: Readonly<Record<string, Schema.Json>> }) =>
    journal.activities['step/carried/1'] ?? null

  const decodeEntry = Schema.decodeUnknownEffect(
    Schema.Struct({
      value: Schema.Struct({
        payload: Schema.Json,
        outcome: Schema.String,
        result: Schema.optionalKey(Schema.Json),
        error: Schema.optionalKey(Schema.Json)
      })
    })
  )

  it.effect.each([
    { over: 'long texts', bulk: bulkOf([`a${'😀'.repeat(200_000)}`, `${'😀'.repeat(200_000)}`]) },
    { over: 'a long list', bulk: bulkOf(Array.from({ length: 20_000 }, (_, index) => `text number ${index}`)) },
    { over: 'text whose JSON is six times it', bulk: bulkOf(['\u0000'.repeat(60_000)]) },
    {
      over: 'many fields',
      bulk: {
        texts: [],
        byName: Object.fromEntries(Array.from({ length: 20_000 }, (_, index) => [`name ${index}`, 'text']))
      }
    }
  ])('holds what fits, as valid Unicode, when the visit carries $over, which the Loop gets whole', ({ bulk }) =>
    Effect.gen(function* () {
      const loop = carrying(bulk)
      const first = yield* testLoop(loop, { input: {} })
      const entry = entryOf(first.journal)

      expect(exitValue(first.result)).toEqual({ status: 'Carried', head: `${total(new Carried({ bulk }))}` })
      expect(journalEntryBytes(entry)).toBeLessThanOrEqual(journalEntryMaxBytes)
      expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(entry)).not.toMatch(/\\ud[89a-f]/u)

      const { value } = yield* decodeEntry(entry)

      expect(value).toMatchObject({ outcome: 'Carried' })
      expect(value).toHaveProperty('result')

      const replayed = yield* testLoop(loop, { input: {}, journal: first.journal })

      expect(replayed.result).toEqual(first.result)
      expect(replayed.activities).toEqual([])
    })
  )

  it.effect('holds that the visit failed when its error is over the cap', () =>
    Effect.gen(function* () {
      const bulk = bulkOf(['x'.repeat(300_000)])
      const run = yield* testLoop(carrying(bulk, true), { input: {} })
      const { value } = yield* decodeEntry(entryOf(run.journal))

      expect(Exit.isFailure(run.result)).toBe(true)
      expect(value).toMatchObject({ outcome: 'Dropped' })
      expect(value).toHaveProperty('error')
      expect(value).not.toHaveProperty('result')
    })
  )

  it.effect('holds the whole record at the cap', () =>
    Effect.gen(function* () {
      const empty = yield* testLoop(carrying(bulkOf([''])), { input: {} })
      const fits = Math.floor((journalEntryMaxBytes - journalEntryBytes(entryOf(empty.journal))) / 2)
      const whole = yield* testLoop(carrying(bulkOf(['x'.repeat(fits)])), { input: {} })
      const over = yield* testLoop(carrying(bulkOf(['x'.repeat(fits + 1)])), { input: {} })

      const encoded = Schema.encodeEffect(Schema.fromJsonString(Schema.Json))

      expect(yield* encoded(entryOf(whole.journal))).not.toContain('Left out')
      expect(yield* encoded(entryOf(over.journal))).toContain('Left out')
    })
  )

  it.effect('leaves a scripted result whole', () =>
    Effect.gen(function* () {
      const bulk = bulkOf([])
      const long = bulkOf(['x'.repeat(300_000)])

      const run = yield* testLoop(carrying(bulk), {
        input: {},
        steps: { carried: carried.succeeded(new Carried({ bulk: long })) }
      })

      expect(exitValue(run.result)).toEqual({ status: 'Carried', head: '300000' })
    })
  )
})

describe('stepManifests', () => {
  it.effect('lists each defined Step with its payload, results and errors as JSON Schema', () =>
    Effect.gen(function* () {
      const [manifest] = yield* stepManifests([green])

      expect(manifest?.name).toBe('green')
      expect(manifest?.payload).toMatchObject({
        type: 'object',
        properties: { changeRequest: { type: 'string', description: 'The ChangeRequest whose pipeline is waited for' } }
      })
      expect(manifest?.success).toMatchObject({
        anyOf: [{ $ref: '#/$defs/GreenEncoded' }, { $ref: '#/$defs/SkippedEncoded' }]
      })
      expect(manifest?.error).toMatchObject({ $ref: '#/$defs/PipelineFailedEncoded' })
      expect(definedSteps()).toContain(green)
    })
  )

  it.effect('refuses two defined Steps with one name, naming where each was defined', () =>
    Effect.gen(function* () {
      const again = step('green', { payload: {}, run: () => Effect.void })
      const refused = stepDefinedTwice(yield* stepManifests([green, again]))

      expect(refused).toBeInstanceOf(StepDefinedTwice)
      expect(refused?.message).toMatch(/"green", at .*step\.test\.ts:\d+:\d+ and at .*step\.test\.ts:\d+:\d+/u)
      expect(stepDefinedTwice(yield* stepManifests([green]))).toBeUndefined()
    })
  )
})
