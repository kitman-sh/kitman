import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { DurableDeferred } from 'effect/workflow'
import {
  agent,
  artifact,
  ask,
  branch,
  call,
  defineLoop,
  first,
  note,
  step,
  testLoop,
  waitFor,
  type LoopServices
} from './index'

const implementer = agent('implementer')

const exitValue = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? exit.value : Cause.squash(exit.cause))

const loopOf = <Out, E>(output: Schema.Codec<Out, unknown>, run: () => Effect.Effect<Out, E, LoopServices>) =>
  defineLoop({
    id: 'gate',
    title: 'Gate',
    input: Schema.Struct({}),
    output,
    agents: { implementer: 'implementer' },
    checkout: 'none',
    capabilities: ['ask', 'call', 'agent_work', 'create_branch'],
    run
  })

const approval = { type: 'change_request.approval', payload: { approved: true } }

const push = { type: 'change_request.pipeline', payload: { head: 'def' } }

class PipelineFailed extends Schema.TaggedError<PipelineFailed>()('PipelineFailed', { head: Schema.String }) {}

const green = step('green', {
  payload: {},
  success: Schema.String,
  error: PipelineFailed,
  run: Effect.fn(function* () {
    const event = yield* waitFor('pipeline', { event: 'change_request.pipeline', timeout: '1 hour' })
    const head = Predicate.isString(event.payload.head) ? event.payload.head : ''

    return event.payload.status === 'success' ? head : yield* new PipelineFailed({ head })
  })
})

const build = defineLoop({
  id: 'build',
  title: 'Build',
  input: Schema.Struct({}),
  output: Schema.Struct({ head: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: () => Effect.succeed({ head: 'built' })
})

const entries = {
  built: call('built', build, {}),
  answered: ask('answered', {
    prompt: 'Ship it?',
    options: ['Ship', 'Hold'],
    recommended: 'Ship',
    recommendationReason: 'It is ready.',
    default: null
  }),
  approved: waitFor('approved', { event: 'change_request.approval', timeout: '1 day' }),
  green: green({})
}

type Entry = keyof typeof entries

/** Each entry's launch, as a `first` stops it when that entry loses. */
const launchOf: Record<Entry, { readonly step: string; readonly deferredName: string }> = {
  built: { step: 'built', deferredName: 'call/built' },
  answered: { step: 'answered', deferredName: 'ask/answered' },
  approved: { step: 'approved', deferredName: 'wait_for/approved' },
  green: { step: 'green/pipeline', deferredName: 'wait_for/green/pipeline' }
}

const settles = {
  children: { built: { head: 'abc' } },
  answers: { answered: 'Ship' },
  events: {
    approved: approval,
    'green/pipeline': { type: 'change_request.pipeline', payload: { status: 'success', head: 'def' } }
  }
}

const approvedOrPushed = () =>
  first('gate', {
    approved: waitFor('approved', { event: 'change_request.approval', timeout: '1 day' }),
    pushed: waitFor('pushed', { event: 'change_request.pipeline', timeout: '1 day' })
  })

describe('first', () => {
  it.effect('gives the entry the script names as winner, tagged with its name, and stops the rest', () =>
    Effect.gen(function* () {
      const gate = loopOf(Schema.Json, () =>
        Effect.map(approvedOrPushed(), won => ({ tag: won._tag, type: won.value.type }))
      )

      const result = yield* testLoop(gate, {
        input: {},
        first: { gate: 'pushed' },
        events: { approved: approval, pushed: push }
      })

      expect(exitValue(result.result)).toEqual({ tag: 'pushed', type: 'change_request.pipeline' })
      expect(result.waits.map(wait => wait.step).sort()).toEqual(['approved', 'pushed'])
      expect(result.stopped).toEqual([{ step: 'approved', deferredName: 'wait_for/approved' }])
    })
  )

  it.effect('gives the same entry on replay without waiting again', () =>
    Effect.gen(function* () {
      const gate = loopOf(Schema.Json, () =>
        Effect.map(approvedOrPushed(), won => ({ tag: won._tag, type: won.value.type }))
      )

      const live = yield* testLoop(gate, {
        input: {},
        first: { gate: 'pushed' },
        events: { approved: approval, pushed: push }
      })

      const replay = yield* testLoop(gate, { input: {}, first: { gate: 'approved' }, journal: live.journal })

      expect(exitValue(replay.result)).toEqual({ tag: 'pushed', type: 'change_request.pipeline' })
      expect(replay.waits).toEqual([])
      expect(replay.stopped).toEqual([])
      expect(replay.activities).toEqual([])
    })
  )

  it.effect.each<Entry>(['built', 'answered', 'approved', 'green'])(
    'takes a Step, call, waitFor and ask in one call, with %s winning and the rest stopped wherever they are listed',
    winner =>
      Effect.gen(function* () {
        const all: readonly Entry[] = ['built', 'answered', 'approved', 'green']
        const losers = all.filter(entry => entry !== winner)

        const gate = loopOf(Schema.Unknown, () =>
          Effect.map(first('gate', entries), won => ({ tag: won._tag, value: won.value }))
        )

        const result = yield* testLoop(gate, { input: {}, first: { gate: winner }, ...settles })

        const values: Record<Entry, Schema.Json> = {
          built: { head: 'abc' },
          answered: 'Ship',
          approved: approval,
          green: 'def'
        }

        expect(exitValue(result.result)).toEqual({ tag: winner, value: values[winner] })
        expect(result.stopped).toEqual(losers.map(loser => launchOf[loser]))
      })
  )

  it.effect('stops a losing agent Step, inside a defined Step or on its own', () =>
    Effect.gen(function* () {
      const drafted = step('drafted', {
        payload: {},
        success: Schema.String,
        run: () => implementer('draft', { prompt: 'Draft', output: Schema.String })
      })

      const gate = loopOf(Schema.Json, () =>
        Effect.map(
          first('gate', {
            approved: entries.approved,
            drafted: drafted({}),
            reviewed: implementer('review', { prompt: 'Review', output: Schema.String })
          }),
          won => won._tag
        )
      )

      const result = yield* testLoop(gate, { input: {}, first: { gate: 'approved' }, events: { approved: approval } })

      expect(exitValue(result.result)).toEqual('approved')
      expect(result.stopped).toEqual([
        { step: 'drafted/draft', deferredName: 'agent_work/drafted/draft' },
        { step: 'review', deferredName: 'agent_work/review' }
      ])
    })
  )

  it.effect('gives the typed failure of an entry that fails first', () =>
    Effect.gen(function* () {
      const gate = loopOf(Schema.Json, () =>
        first('gate', { approved: entries.approved, green: entries.green }).pipe(
          Effect.map(won => won._tag),
          Effect.catchTag('PipelineFailed', failed => Effect.succeed(`red at ${failed.head}`))
        )
      )

      const result = yield* testLoop(gate, {
        input: {},
        first: { gate: 'green' },
        events: { 'green/pipeline': { type: 'change_request.pipeline', payload: { status: 'failed', head: 'bad' } } }
      })

      expect(exitValue(result.result)).toEqual('red at bad')
      expect(result.stopped).toEqual([launchOf.approved])
    })
  )

  it.effect('leaves a kept entry running, and asking for its Step again later gives its result', () =>
    Effect.gen(function* () {
      const gate = loopOf(Schema.Json, () =>
        Effect.gen(function* () {
          const won = yield* first('gate', { built: entries.built, approved: entries.approved }, { keep: ['built'] })
          const built = yield* call('built', build, {})

          return { won: won._tag, head: built.head }
        })
      )

      const result = yield* testLoop(gate, {
        input: {},
        first: { gate: 'approved' },
        events: { approved: approval },
        children: { built: { head: 'abc' } }
      })

      expect(exitValue(result.result)).toEqual({ won: 'approved', head: 'abc' })
      expect(result.stopped).toEqual([])
      expect(result.childLaunches.map(child => child.step)).toEqual(['built'])

      const replay = yield* testLoop(gate, { input: {}, journal: result.journal })

      expect(exitValue(replay.result)).toEqual({ won: 'approved', head: 'abc' })
      expect(replay.childLaunches).toEqual([])
    })
  )

  it.effect('settles a kept defined Step from the script once the first has its winner', () =>
    Effect.gen(function* () {
      const drafted = step('drafted', {
        payload: {},
        success: Schema.String,
        run: () => implementer('draft', { prompt: 'Draft', output: Schema.String })
      })

      const gate = loopOf(Schema.Json, () =>
        Effect.gen(function* () {
          const won = yield* first('gate', { approved: entries.approved, drafted: drafted({}) }, { keep: ['drafted'] })

          return { won: won._tag, draft: yield* drafted({}) }
        })
      )

      const result = yield* testLoop(gate, {
        input: {},
        first: { gate: 'approved' },
        events: { approved: approval },
        outputs: { 'drafted/draft': 'a plan' }
      })

      expect(exitValue(result.result)).toEqual({ won: 'approved', draft: 'a plan' })
      expect(result.agentLaunches.map(launch => launch.step)).toEqual(['drafted/draft'])
    })
  )

  it.effect('records a kept defined Step that had ended once, though it is asked for again', () =>
    Effect.gen(function* () {
      const drafted = step('drafted', {
        payload: {},
        success: Schema.String,
        run: () => implementer('draft', { prompt: 'Draft', output: Schema.String })
      })

      const gate = loopOf(Schema.Json, () =>
        Effect.gen(function* () {
          yield* first('gate', { ready: Effect.succeed('ready'), drafted: drafted({}) }, { keep: ['drafted'] })

          return yield* drafted({})
        })
      )

      const result = yield* testLoop(gate, { input: {}, outputs: { 'drafted/draft': 'a plan' } })

      expect(exitValue(result.result)).toBe('a plan')
      expect(result.visits.map(visit => visit.name)).toEqual(['drafted'])
      expect(result.steps.map(taken => taken.name)).toEqual(['drafted/draft', 'gate'])
    })
  )

  it.effect('takes host Steps in losing, kept and winning entries, and runs none of them again on replay', () =>
    Effect.gen(function* () {
      const noted = (name: string) => note(name, { text: 'Waiting.' })

      const drafted = Effect.gen(function* () {
        const cut = yield* branch('cut', { branch: 'release/1.0' })
        const draft = yield* implementer('draft', { prompt: 'Draft', output: Schema.String })

        return `${draft} on ${cut.branch}`
      })

      const gate = loopOf(Schema.Json, () =>
        Effect.gen(function* () {
          const won = yield* first(
            'gate',
            {
              pushed: Effect.andThen(
                noted('before-push'),
                waitFor('pushed', { event: 'change_request.pipeline', timeout: '1 day' })
              ),
              drafted,
              approved: Effect.andThen(
                artifact('findings', { kind: 'review', title: 'Findings', text: 'None.' }),
                entries.approved
              ),
              closed: Effect.andThen(
                noted('before-close'),
                waitFor('closed', { event: 'change_request.closed', timeout: '1 day' })
              )
            },
            { keep: ['drafted'] }
          )

          return { won: won._tag, draft: yield* drafted }
        })
      )

      const live = yield* testLoop(gate, {
        input: {},
        first: { gate: 'approved' },
        events: { approved: approval },
        outputs: { draft: 'a plan' }
      })

      const settled = { won: 'approved', draft: 'a plan on release/1.0' }

      expect(exitValue(live.result)).toEqual(settled)
      expect(live.agentLaunches.map(launch => launch.step)).toEqual(['draft'])
      expect(live.stopped.map(stopped => stopped.step)).toEqual(['pushed', 'closed'])

      const replay = yield* testLoop(gate, { input: {}, journal: live.journal })

      expect(exitValue(replay.result)).toEqual(settled)
      expect(replay.activities).toEqual([])
    })
  )

  it.effect('is won by the first entry to settle, in entry order, when the script names no winner', () =>
    Effect.gen(function* () {
      const gate = loopOf(Schema.Json, () => Effect.map(approvedOrPushed(), won => won._tag))

      const result = yield* testLoop(gate, { input: {}, events: { approved: approval, pushed: push } })

      expect(exitValue(result.result)).toEqual('approved')
      expect(result.waits.map(wait => wait.step)).toEqual(['approved'])
      expect(result.stopped).toEqual([{ step: 'pushed', deferredName: 'wait_for/pushed' }])
    })
  )

  it.effect('gives the entry the script names, even when another listed before it settles without a launch', () =>
    Effect.gen(function* () {
      const gate = loopOf(Schema.Json, () =>
        Effect.map(
          first('gate', {
            ready: Effect.succeed('ready'),
            approved: entries.approved
          }),
          won => won._tag
        )
      )

      const result = yield* testLoop(gate, {
        input: {},
        first: { gate: 'approved' },
        events: { approved: approval }
      })

      expect(exitValue(result.result)).toEqual('approved')
    })
  )

  it.effect.each([
    { settles: 'fails', entry: Effect.fail(new PipelineFailed({ head: 'bad' })) },
    { settles: 'dies', entry: Effect.die('bug') }
  ])('fails the test Run when an entry scripted to lose $settles without a launch, as it would win live', ({ entry }) =>
    Effect.gen(function* () {
      const gate = loopOf(Schema.Json, () =>
        Effect.map(first('gate', { broken: entry, approved: entries.approved }), won => won._tag)
      )

      const result = yield* testLoop(gate, { input: {}, first: { gate: 'approved' }, events: { approved: approval } })

      expect(Exit.isFailure(result.result) && Cause.hasDies(result.result.cause)).toBe(true)
      expect(String(exitValue(result.result))).toContain('"broken"')
    })
  )

  describe('with an agent whose Output is refused', () => {
    const Short = Schema.String.check(Schema.isMaxLength(3))
    const draft = implementer('draft', { prompt: 'Draft', output: Short })
    const parked = Effect.as(DurableDeferred.await(DurableDeferred.make('parked')), 'never')
    const refused = { input: {}, outputs: { draft: 'a long plan' } }

    it.effect('goes on from a refusal only inside the entry that made the call, live and replayed', () =>
      Effect.gen(function* () {
        const gate = loopOf(Schema.Json, () =>
          Effect.map(
            first('gate', {
              parks: draft.pipe(Effect.catch(() => parked)),
              asksAgain: draft.pipe(Effect.catch(error => Effect.succeed(error._tag)))
            }),
            won => ({ tag: won._tag, value: won.value })
          )
        )

        const live = yield* testLoop(gate, { ...refused, sentBack: { draft: ['a long plan', 'ok'] } })

        expect(exitValue(live.result)).toEqual({ tag: 'asksAgain', value: 'DuplicateStep' })

        const replay = yield* testLoop(gate, { input: {}, journal: live.journal })

        expect(exitValue(replay.result)).toEqual(exitValue(live.result))
        expect(replay.activities).toEqual([])
      })
    )

    it.effect('retries the call inside its entry, live and replayed', () =>
      Effect.gen(function* () {
        const gate = loopOf(Schema.Json, () =>
          Effect.map(first('gate', { parked, drafted: Effect.retry(draft, { times: 1 }) }), won => won._tag)
        )

        const live = yield* testLoop(gate, { ...refused, sentBack: { draft: ['a long plan', 'ok'] } })

        expect(exitValue(live.result)).toBe('drafted')
        expect(live.agentLaunches).toHaveLength(3)

        const replay = yield* testLoop(gate, { input: {}, journal: live.journal })

        expect(exitValue(replay.result)).toEqual(exitValue(live.result))
        expect(replay.activities).toEqual([])
      })
    )

    it.effect('does not go on outside the entry that won with a refusal, live and replayed', () =>
      Effect.gen(function* () {
        const asked = draft.pipe(Effect.catch(error => Effect.succeed(error._tag)))

        const gate = loopOf(Schema.Json, () =>
          Effect.gen(function* () {
            const won = yield* first('gate', { asked, parked: parked })

            return [won.value, yield* asked]
          })
        )

        const live = yield* testLoop(gate, refused)

        expect(exitValue(live.result)).toEqual(['OutputInvalid', 'DuplicateStep'])

        const replay = yield* testLoop(gate, { input: {}, journal: live.journal })

        expect(exitValue(replay.result)).toEqual(exitValue(live.result))
      })
    )

    it.effect('stops a round it launched by its Step’s name', () =>
      Effect.gen(function* () {
        const gate = loopOf(Schema.Json, () =>
          Effect.map(
            first('gate', {
              drafting: Effect.andThen(draft, parked),
              approved: entries.approved
            }),
            won => won._tag
          )
        )

        const live = yield* testLoop(gate, { ...refused, sentBack: { draft: ['ok'] }, events: { approved: approval } })

        expect(exitValue(live.result)).toBe('approved')
        expect(live.stopped).toEqual([
          { step: 'draft', deferredName: 'agent_work/draft' },
          { step: 'draft', deferredName: 'agent_work#2/draft' }
        ])
      })
    )
  })
})
