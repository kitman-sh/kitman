import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { ForbiddenError } from '../http-error'
import type { ActorContext } from './actor-context'
import { personDeciding } from './person-deciding'

const refusal = new ForbiddenError('Only a person decides this')

const ownAgent: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'ada',
  toolName: 'Claude Code',
  sessionId: 'session-1',
  credentialType: 'agent_auth'
}

const decided = (actor: ActorContext, words?: string) => personDeciding(actor, words, refusal)

describe('personDeciding', () => {
  it.effect('names the person and what they said when their own agent passes it on', () =>
    Effect.gen(function* () {
      expect(yield* decided(ownAgent, '  Accept it for me ')).toEqual({
        personId: 'ada',
        through: {
          personId: 'ada',
          agentId: 'agent-1',
          agentName: 'Claude Code',
          sessionId: 'session-1',
          words: 'Accept it for me'
        }
      })
    })
  )

  it.effect('takes a person signed in as themselves at their click, whatever words come with it', () =>
    Effect.gen(function* () {
      const person: ActorContext = { actorType: 'human', actorId: 'ada', userId: 'ada' }

      expect(yield* decided(person, 'Accept it for me')).toEqual({ personId: 'ada' })
    })
  )

  it.effect.each([
    ['a Loop or a PM acting for the person', { ...ownAgent, toolName: 'loop', credentialType: undefined }],
    ["an agent calling with a Step's credential", { ...ownAgent, inStep: true }],
    ['an autonomous AgentIdentity', { actorType: 'agent', actorId: 'a', agentId: 'a', credentialType: 'agent_auth' }]
  ] as const)('refuses %s, with the words', ([, { credentialType, ...actor }]) =>
    Effect.gen(function* () {
      const calling: ActorContext = { ...actor, ...(credentialType === undefined ? undefined : { credentialType }) }

      expect(yield* Effect.flip(decided(calling, 'Accept it for me'))).toBe(refusal)
    })
  )

  it.effect('says what to send when the words are missing', () =>
    Effect.gen(function* () {
      for (const words of [undefined, '', '  '])
        expect(yield* Effect.flip(decided(ownAgent, words))).toMatchObject({
          status: 403,
          code: 'persons_words_missing',
          message: expect.stringContaining('call again with `personsWords`')
        })
    })
  )
})
