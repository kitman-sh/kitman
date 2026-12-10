import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { converse, defineLoop, testLoop } from './index'

const Plan = Schema.Struct({ goal: Schema.String })

const talk = defineLoop({
  id: 'talk',
  title: 'Talk',
  agents: { pm: 'agent-pm' },
  checkout: 'none',
  capabilities: ['agent_work'],
  input: Schema.Struct({}),
  output: Schema.Union([Schema.Struct({ goal: Schema.String }), Schema.Struct({ ended: Schema.Literal(true) })]),
  run: () =>
    Effect.gen(function* () {
      const talked = yield* converse('talk', { agent: 'pm', prompt: 'Shape the next Mission', output: Plan })

      return 'ended' in talked ? talked : talked.output
    })
})

describe('converse', () => {
  it.effect('gives the Loop the Output its session submitted, decoded against its output', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(talk, { input: {}, conversations: { talk: { output: { goal: 'Ship it' } } } })

      expect(ran.result).toEqual(Exit.succeed({ goal: 'Ship it' }))
      expect(ran.conversations).toEqual([
        { step: 'talk', agent: 'agent-pm', prompt: 'Shape the next Mission', output: expect.any(Object) }
      ])
      expect(ran.agentLaunches).toEqual([])
    })
  )

  it.effect('gives the Loop Ended when the conversation ended without an Output', () =>
    Effect.gen(function* () {
      const ran = yield* testLoop(talk, { input: {}, conversations: { talk: { ended: true } } })

      expect(ran.result).toEqual(Exit.succeed({ ended: true }))
    })
  )

  it.effect('replays a settled conversation from the journal without opening it again', () =>
    Effect.gen(function* () {
      const first = yield* testLoop(talk, { input: {}, conversations: { talk: { output: { goal: 'Ship it' } } } })
      const replayed = yield* testLoop(talk, { input: {}, journal: first.journal })

      expect(replayed.result).toEqual(Exit.succeed({ goal: 'Ship it' }))
      expect(replayed.conversations).toEqual([])
    })
  )
})
